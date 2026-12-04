// The Input's batch list: more files to run the graph on. The Input's own path stays the file
// the editor shows; ◀ ▶ makes another file of the list the shown one.
import { useEffect, useState } from "react";
import { pickOpenFiles } from "../ipc/ffmpeg";
import { pathKey } from "../batch/prepare";
import { splitPath } from "../model/sequence";
import type { InputNodeData } from "../model/types";
import { useGraph } from "../store/graph";
import { batchFiles } from "../ui/batch";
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
  const go = (k: number) => r && r.files.length && setPath(r.files[(k + r.files.length) % r.files.length]);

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
          <div className="row batch-nav">
            <span className={`small ${r?.error || (r && !r.files.length) ? "warning-text" : "muted"}`}>
              {!r ? "Looking for files…" : r.error ? r.error : `${r.files.length} file${r.files.length === 1 ? "" : "s"}${at < 0 && r.files.length ? " (the shown file is not one of them)" : ""}`}
            </span>
            <span className="spacer" />
            <button className="small" disabled={!r?.files.length} title="Show the previous file" onClick={() => go(at < 0 ? 0 : at - 1)}>
              ◀
            </button>
            <span className="small mono">{r?.files.length ? `${at + 1 || "–"}/${r.files.length}` : "–"}</span>
            <button className="small" disabled={!r?.files.length} title="Show the next file" onClick={() => go(at + 1)}>
              ▶
            </button>
          </div>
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
