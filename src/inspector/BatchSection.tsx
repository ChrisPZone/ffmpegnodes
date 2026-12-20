// The Input's batch list: more files to run the graph on. The Input's own path stays the file
// the editor shows; clicking a file of the list (or ↑ ↓ in it) makes it the shown one.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { pickOpenFiles } from "../ipc/ffmpeg";
import { pathKey } from "../batch/prepare";
import { splitPath } from "../model/sequence";
import type { InputNodeData } from "../model/types";
import { useGraph } from "../store/graph";
import { batchFiles } from "../ui/batch";
import { ITEM_DOT, ITEM_TEXT } from "../ui/BatchPanel";
import { belowFolder, commonFolder, filterFiles, lastBatchItems } from "../batch/fileList";
import { CommitText, Section } from "./widgets";

type Files = { files: string[]; unmatched: string[]; error?: string };

/** The files a batch list names, re-read 300 ms after it changes. */
export function useBatchFiles(items: string[] | undefined): Files | undefined {
  const [r, setR] = useState<Files>();
  const key = (items ?? []).join("\n");
  useEffect(() => {
    if (!key.trim()) {
      setR(undefined);
      return;
    }
    let live = true;
    const t = setTimeout(() => {
      batchFiles(key.split("\n")).then(
        (x) => live && setR(x),
        (e) => live && setR({ files: [], unmatched: [], error: String(e) }),
      );
    }, 300);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [key]);
  return r;
}

export function BatchSection({ id, d, setPath }: { id: string; d: InputNodeData; setPath: (p: string) => void }) {
  const updateData = useGraph((s) => s.updateData);
  const items = d.batch?.items ?? [];
  const setItems = (next: string[]) => updateData(id, (x) => (x.kind === "input" ? { ...x, batch: next.length ? { items: next } : undefined } : x));
  const r = useBatchFiles(items);
  const at = r ? r.files.findIndex((f) => pathKey(f) === pathKey(d.path)) : -1;

  const addFiles = async () => {
    const picked = await pickOpenFiles();
    if (picked.length) setItems([...items, ...picked.filter((p) => !items.includes(p))]);
  };
  const addPattern = () => {
    const { dir, name } = splitPath(d.path.trim());
    const ext = /\.([A-Za-z0-9]+)$/.exec(name)?.[1];
    setItems([...items, `${dir}*${ext ? `.${ext}` : ""}`]);
  };

  return (
    <Section title="Batch" collapsed changed={items.length > 0}>
      {!items.length && <p className="muted small">Run this graph on more files: add files, or a pattern like C:/videos/*.mkv (** for subfolders).</p>}
      {items.map((it, i) => (
        <div key={i} className="row batch-item">
          <CommitText value={it} onCommit={(v) => setItems(items.map((x, k) => (k === i ? v : x)).filter((x, k) => k !== i || x.trim()))} placeholder="C:/videos/*.mkv" />
          <button className="icon" title="Remove" onClick={() => setItems(items.filter((_, k) => k !== i))}>
            ×
          </button>
        </div>
      ))}
      <div className="row">
        <button onClick={() => void addFiles()}>Add files…</button>
        <button onClick={addPattern} title="A pattern for the files next to this one">Add pattern</button>
      </div>
      {items.length > 0 && (
        <>
          <div className={`small ${r?.error || (r && !r.files.length) ? "warning-text" : "muted"}`}>
            {!r ? "Looking for files…" : r.error ? r.error : `${r.files.length} file${r.files.length === 1 ? "" : "s"}${at < 0 && r.files.length ? " (the shown file is not one of them)" : ""}`}
          </div>
          {!!r?.files.length && <FileList files={r.files} at={at} setPath={setPath} />}
          {r?.unmatched.map((u) => (
            <div key={u} className="small warning-text">
              No files: {u}
            </div>
          ))}
        </>
      )}
    </Section>
  );
}

/** Above this many files the list gets a filter box. */
const FILTER_FROM = 30;

/** The batch's files; the shown one is selected, a click or ↑ ↓ shows another. */
function FileList({ files, at, setPath }: { files: string[]; at: number; setPath: (p: string) => void }) {
  const batches = useGraph((s) => s.batches);
  const focusJob = useGraph((s) => s.focusJob);
  const jobs = useGraph((s) => s.jobs);
  const [query, setQuery] = useState("");
  const folder = useMemo(() => commonFolder(files), [files]);
  const shown = useMemo(() => (files.length > FILTER_FROM ? filterFiles(files, folder, query) : files.map((_, i) => i)), [files, folder, query]);
  const last = useMemo(() => lastBatchItems(batches), [batches]);
  const list = useRef<HTMLDivElement>(null);

  // keep the shown file in view
  useEffect(() => {
    list.current?.querySelector(".selected")?.scrollIntoView({ block: "nearest" });
  }, [at, shown]);

  const onKey = (e: KeyboardEvent) => {
    if (!shown.length) return;
    const k = shown.indexOf(at);
    const next = e.key === "ArrowDown" ? (k < 0 ? 0 : Math.min(shown.length - 1, k + 1)) : e.key === "ArrowUp" ? (k < 0 ? 0 : Math.max(0, k - 1)) : e.key === "Home" ? 0 : e.key === "End" ? shown.length - 1 : undefined;
    if (next === undefined) return;
    e.preventDefault();
    if (shown[next] !== at) setPath(files[shown[next]]);
  };

  return (
    <>
      {files.length > FILTER_FROM && (
        <input type="search" className="batch-filter" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={`Filter ${files.length} files…`} />
      )}
      {folder && (
        <div className="small muted batch-folder" title={folder}>
          {folder}
        </div>
      )}
      <div ref={list} className="batch-files" role="listbox" tabIndex={0} aria-label="Batch files" aria-activedescendant={at >= 0 ? `batch-file-${at}` : undefined} onKeyDown={onKey}>
        {shown.map((i) => {
          const f = files[i];
          const it = last.get(pathKey(f));
          const job = it?.jobId ? jobs.find((j) => j.id === it.jobId) : undefined;
          return (
            <div
              key={f}
              id={`batch-file-${i}`}
              role="option"
              aria-selected={i === at}
              className={`batch-file${i === at ? " selected" : ""}`}
              title={[f, it?.error ?? ""].filter(Boolean).join("\n")}
              onClick={() => i !== at && setPath(f)}
            >
              <span className={`job-dot ${it ? ITEM_DOT[it.state] : ""}`} />
              <FileName name={belowFolder(f, folder)} />
              {it &&
                (job ? (
                  <button className={`link small batch-file-state ${it.state}`} title="Show the job" onClick={(e) => (e.stopPropagation(), focusJob(job.id))}>
                    {ITEM_TEXT[it.state] || "running"}
                  </button>
                ) : (
                  <span className={`small batch-file-state ${it.state}`}>{ITEM_TEXT[it.state] || "running"}</span>
                ))}
            </div>
          );
        })}
        {!shown.length && <div className="small muted batch-file">No file matches the filter.</div>}
      </div>
    </>
  );
}

/** A name cut in the middle when it doesn't fit: the end (number, extension) stays visible. */
function FileName({ name }: { name: string }) {
  const chars = [...name];
  const tail = chars.length > 24 ? chars.slice(-14).join("") : "";
  return (
    <span className="batch-file-name">
      <span className="head">{tail ? chars.slice(0, -14).join("") : name}</span>
      {tail && <span className="tail">{tail}</span>}
    </span>
  );
}
