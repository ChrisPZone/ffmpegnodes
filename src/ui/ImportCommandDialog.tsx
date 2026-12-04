import { useEffect, useMemo, useRef, useState } from "react";
import * as ipc from "../ipc/ffmpeg";
import { filterHelpFor, newId, useGraph } from "../store/graph";
import { importCommand, readCommand, type ParsedCommand } from "../import/importCommand";
import { hasInstanceNames, type ImportResult } from "../import/build";

const PLACEHOLDER = 'ffmpeg -i input.mp4 -vf "fps=1/5,scale=320:-2" -c:v libx264 thumbs.mp4';

/** Paste an ffmpeg command; its inputs, filters, encoders and outputs are added to the graph. */
export function ImportCommandDialog({ onClose }: { onClose: () => void }) {
  const settings = useGraph((s) => s.settings);
  const caps = useGraph((s) => s.caps);
  const [text, setText] = useState("");
  // file names typed in the dialog, by input / output index
  const [inPaths, setInPaths] = useState<Record<number, string>>({});
  const [outPaths, setOutPaths] = useState<Record<number, string>>({});
  const [result, setResult] = useState<ImportResult>();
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

  // probe the files and build the nodes a moment after the last change
  useEffect(() => {
    const id = ++run.current;
    setResult(undefined);
    if (!cmd) return;
    setChecking(true);
    const t = setTimeout(() => {
      const st = useGraph.getState();
      importCommand(
        cmd,
        { probe: (path, args) => ipc.probeFile(path, settings, args), filterHelp: (name) => filterHelpFor(name, settings) },
        { caps, existing: { nodes: st.nodes, edges: st.edges }, newId },
      )
        .then((r) => id === run.current && setResult(r))
        .catch((e) => id === run.current && setResult({ graph: { nodes: [], edges: [] }, notes: [{ level: "error", text: String(e) }], reused: [] }))
        .finally(() => id === run.current && setChecking(false));
    }, 400);
    return () => clearTimeout(t);
  }, [cmd, caps, settings]);

  const add = () => {
    if (!result) return;
    const st = useGraph.getState();
    st.insertGraph(result.graph);
    const n = result.graph.nodes.length;
    const warnings = result.notes.filter((x) => x.level !== "info").length;
    st.showToast(`Added ${n} node${n === 1 ? "" : "s"}${warnings ? `, ${warnings} warning${warnings === 1 ? "" : "s"}` : ""}.`);
    onClose();
  };

  // an answer to "Copy for AI": its filters carry the old nodes' names, but there is no merge yet
  const fromAi = useMemo(() => !!read.cmd && hasInstanceNames(read.cmd), [read]);
  const notes = result ? [...result.notes].sort((a, b) => rank(a.level) - rank(b.level)) : read.cmd?.notes ?? [];
  const nodes = result?.graph.nodes.length ?? 0;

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
        {checking && <p className="muted small">Reading files…</p>}
        {fromAi && result && <p className="small">Added as new nodes next to the old ones. Delete the old ones when you're happy.</p>}
        {notes.length > 0 && (
          <ul className="import-notes small">
            {notes.map((n, i) => (
              <li key={i} className={n.level}>{n.text}</li>
            ))}
          </ul>
        )}
        <div className="row end">
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!result || checking || nodes === 0} onClick={add}>
            {result && nodes ? `Add ${nodes} nodes` : "Add to graph"}
          </button>
        </div>
      </div>
    </div>
  );
}

const rank = (l: string) => (l === "error" ? 0 : l === "warning" ? 1 : 2);
