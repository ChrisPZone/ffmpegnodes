import { useEffect, useMemo, useRef, useState } from "react";
import * as ipc from "../ipc/ffmpeg";
import { filterHelpFor, newId, useGraph } from "../store/graph";
import { importCommand, mergeCommand, readCommand, type ParsedCommand } from "../import/importCommand";
import { hasInstanceNames, type ImportResult } from "../import/build";
import type { MergeChange, MergeResult } from "../import/merge";

const PLACEHOLDER = 'ffmpeg -i input.mp4 -vf "fps=1/5,scale=320:-2" -c:v libx264 thumbs.mp4';

type Mode = "merge" | "add";
type Result = ({ mode: "merge" } & MergeResult) | ({ mode: "add" } & ImportResult);

/**
 * Paste an ffmpeg command. Its inputs, filters, encoders and outputs are added to the graph, or the
 * graph is changed to match it (the default for an answer to "Copy for AI").
 */
export function ImportCommandDialog({ onClose }: { onClose: () => void }) {
  const settings = useGraph((s) => s.settings);
  const caps = useGraph((s) => s.caps);
  const [text, setText] = useState("");
  // file names typed in the dialog, by input / output index
  const [inPaths, setInPaths] = useState<Record<number, string>>({});
  const [outPaths, setOutPaths] = useState<Record<number, string>>({});
  const nodes = useGraph((s) => s.nodes);
  const edges = useGraph((s) => s.edges);
  const [picked, setPicked] = useState<Mode>();
  const [result, setResult] = useState<Result>();
  const [failed, setFailed] = useState<string>();
  const [checking, setChecking] = useState(false);
  const run = useRef(0);

  const read = useMemo((): { cmd?: ParsedCommand; error?: string } => {
    if (!text.trim()) return {};
    try {
      return { cmd: readCommand(text) };
    } catch (e) {
      return { error: (e as Error).message };
    }
  }, [text]);

  const cmd = useMemo((): ParsedCommand | undefined => {
    if (!read.cmd) return undefined;
    return {
      ...read.cmd,
      inputs: read.cmd.inputs.map((f, k) => ({ ...f, path: inPaths[k] ?? f.path })),
      outputs: read.cmd.outputs.map((f, k) => ({ ...f, path: outPaths[k] ?? f.path })),
    };
  }, [read, inPaths, outPaths]);

  // an answer to "Copy for AI": its filters carry the names of the graph's nodes
  const fromAi = useMemo(() => !!read.cmd && hasInstanceNames(read.cmd), [read]);
  const canMerge = nodes.some((n) => n.data.kind === "muxer");
  const mode: Mode = canMerge ? (picked ?? (fromAi ? "merge" : "add")) : "add";

  // probe the files and build the nodes a moment after the last change
  useEffect(() => {
    const id = ++run.current;
    setResult(undefined);
    setFailed(undefined);
    if (!cmd) return;
    setChecking(true);
    const t = setTimeout(() => {
      const files = { probe: (path: string, args: string[]) => ipc.probeFile(path, settings, args), filterHelp: (name: string) => filterHelpFor(name, settings) };
      const opts = { caps, existing: { nodes, edges }, newId };
      const work: Promise<Result> =
        mode === "merge" ? mergeCommand(cmd, files, opts).then((r) => ({ mode, ...r })) : importCommand(cmd, files, opts).then((r) => ({ mode, ...r }));
      work
        .then((r) => id === run.current && setResult(r))
        .catch((e) => id === run.current && setFailed(String(e)))
        .finally(() => id === run.current && setChecking(false));
    }, 400);
    return () => clearTimeout(t);
  }, [cmd, caps, settings, mode, nodes, edges]);

  const apply = () => {
    if (!result) return;
    const st = useGraph.getState();
    const warnings = result.notes.filter((x) => x.level !== "info").length;
    const more = warnings ? `, ${warnings} warning${warnings === 1 ? "" : "s"}` : "";
    if (result.mode === "merge") {
      st.replaceGraph(result.graph);
      st.showToast(`${count(result.changes.length, "node")} changed, added or removed${more}. Undo brings the old graph back.`);
    } else {
      st.insertGraph(result.graph);
      st.showToast(`Added ${count(result.graph.nodes.length, "node")}${more}.`);
    }
    onClose();
  };

  const notes = result ? [...result.notes].sort((a, b) => rank(a.level) - rank(b.level)) : read.cmd?.notes ?? [];
  const size = !result ? 0 : result.mode === "merge" ? result.changes.length : result.graph.nodes.length;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal import-command" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Paste command">
        <h3>Paste an ffmpeg command</h3>
        <textarea
          autoFocus
          spellCheck={false}
          rows={5}
          value={text}
          placeholder={PLACEHOLDER}
          onChange={(e) => {
            setText(e.target.value);
            setInPaths({});
            setOutPaths({});
          }}
        />
        {read.error && <p className="error-text">{read.error}</p>}
        {cmd && (
          <div className="import-files">
            {cmd.inputs.map((f, k) => (
              <label className="field" key={`i${k}`}>
                <span className="field-label">Input {cmd.inputs.length > 1 ? k + 1 : ""}</span>
                <span className="field-control">
                  <input type="text" value={f.path} onChange={(e) => setInPaths({ ...inPaths, [k]: e.target.value })} />
                  <button onClick={async () => { const p = await ipc.pickOpenFile(); if (p) setInPaths({ ...inPaths, [k]: p }); }}>Browse…</button>
                </span>
              </label>
            ))}
            {cmd.outputs.map((f, k) => (
              <label className="field" key={`o${k}`}>
                <span className="field-label">Output {cmd.outputs.length > 1 ? k + 1 : ""}</span>
                <span className="field-control">
                  <input type="text" value={f.path} onChange={(e) => setOutPaths({ ...outPaths, [k]: e.target.value })} />
                  <button onClick={async () => { const p = await ipc.pickSaveFile(f.path); if (p) setOutPaths({ ...outPaths, [k]: p }); }}>Browse…</button>
                </span>
              </label>
            ))}
          </div>
        )}
        {cmd && canMerge && (
          <div className="import-mode" role="radiogroup" aria-label="What to do with the command">
            {(["merge", "add"] as const).map((m) => (
              <label key={m}>
                <input type="radio" name="import-mode" checked={mode === m} onChange={() => setPicked(m)} />
                {m === "merge" ? "Change the graph to match" : "Add as new nodes"}
              </label>
            ))}
          </div>
        )}
        {checking && <p className="muted small">Reading files…</p>}
        {failed && <p className="error-text">{failed}</p>}
        {result?.mode === "merge" && result.blocked && <p className="error-text">{result.blocked} You can still add the command as new nodes.</p>}
        {result?.mode === "merge" && !result.blocked && !size && <p className="small">The graph already writes this command.</p>}
        {result?.mode === "merge" && size > 0 && <Changes list={result.changes} />}
        {notes.length > 0 && (
          <ul className="import-notes small">
            {notes.map((n, i) => (
              <li key={i} className={n.level}>{n.text}</li>
            ))}
          </ul>
        )}
        <div className="row end">
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!result || checking || size === 0} onClick={apply}>
            {mode === "merge" ? "Apply changes" : size ? `Add ${count(size, "node")}` : "Add to graph"}
          </button>
        </div>
      </div>
    </div>
  );
}

const KINDS: Record<MergeChange["kind"], string> = { changed: "changed", added: "new", removed: "removed" };

function Changes({ list }: { list: MergeChange[] }) {
  return (
    <ul className="change-list merge">
      {list.map((c) => (
        <li key={c.nodeId}>
          <span className={`level ${c.kind}`}>{KINDS[c.kind]}</span>
          <span>
            <b>{c.title}</b>
            {c.detail && <span className="detail"> {c.detail}</span>}
          </span>
          {c.lines.map((l, i) => (
            <span key={i} className="note small">{l}</span>
          ))}
          {c.warning && <span className="note small warn">{c.warning}</span>}
        </li>
      ))}
    </ul>
  );
}

const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
const rank = (l: string) => (l === "error" ? 0 : l === "warning" ? 1 : 2);
