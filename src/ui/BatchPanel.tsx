// A batch run's popup: one row per file with its state, the running file's progress and why a
// file failed. A row's job opens its own popup.
import { useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useGraph, type BatchItem, type BatchState } from "../store/graph";
import { shortGpuName } from "../model/devices";
import { splitPath } from "./jobInfo";
import { stopBatch } from "./batch";

const WIDTH = 520;

export function batchCounts(b: BatchState) {
  const count = (...s: BatchItem["state"][]) => b.items.filter((i) => s.includes(i.state)).length;
  return { finished: count("done", "failed", "skipped", "cancelled"), done: count("done"), failed: count("failed"), skipped: count("skipped"), running: count("running") };
}

export const batchStatusClass = (b: BatchState) => (b.running ? "running" : batchCounts(b).failed ? "failed" : b.items.some((i) => i.state === "cancelled") ? "cancelled" : "success");

const batchStatusText = (b: BatchState) => (b.running ? (b.stopping ? "Stopping…" : "Running") : { running: "", failed: "Done, with failures", cancelled: "Stopped", success: "Done" }[batchStatusClass(b)]);

export const ITEM_DOT: Record<BatchItem["state"], string> = { queued: "", preparing: "", ready: "", running: "running", done: "success", failed: "failed", skipped: "cancelled", cancelled: "cancelled" };
export const ITEM_TEXT: Record<BatchItem["state"], string> = { queued: "waiting", preparing: "reading", ready: "ready", running: "", done: "done", failed: "failed", skipped: "skipped", cancelled: "stopped" };

export function BatchPanels() {
  const batches = useGraph((s) => s.batches);
  return (
    <>
      {batches.filter((b) => !b.minimized).map((b) => (
        <BatchPanel key={b.id} b={b} />
      ))}
    </>
  );
}

function BatchPanel({ b }: { b: BatchState }) {
  const focusBatch = useGraph((s) => s.focusBatch);
  const updateBatch = useGraph((s) => s.updateBatch);
  const removeBatch = useGraph((s) => s.removeBatch);
  const focusJob = useGraph((s) => s.focusJob);
  const jobs = useGraph((s) => s.jobs);
  const gpus = useGraph((s) => s.gpus);
  const [pos, setPos] = useState(() => ({ x: Math.max(8, Math.min(window.innerWidth - WIDTH - 340, 220)), y: 72 }));
  const drag = useRef<{ dx: number; dy: number } | null>(null);
  const c = batchCounts(b);

  const onPointerDown = (e: ReactPointerEvent<HTMLElement>) => {
    focusBatch(b.id);
    if ((e.target as HTMLElement).closest("button") || e.button !== 0) return;
    drag.current = { dx: e.clientX - pos.x, dy: e.clientY - pos.y };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLElement>) => {
    const d = drag.current;
    if (!d) return;
    setPos({ x: Math.min(window.innerWidth - 80, Math.max(80 - WIDTH, e.clientX - d.dx)), y: Math.min(window.innerHeight - 40, Math.max(0, e.clientY - d.dy)) });
  };
  const laneName = (lane?: number) => {
    const gpu = lane === undefined ? undefined : b.lanes[lane];
    if (gpu === undefined || b.lanes.length < 2) return "";
    const name = gpus?.find((g) => g.index === gpu)?.name;
    return name ? `GPU ${gpu} · ${shortGpuName(name)}` : `GPU ${gpu}`;
  };
  const cls = batchStatusClass(b);

  return (
    <section className={`job-panel batch-panel ${cls}`} style={{ left: pos.x, top: pos.y, width: WIDTH, zIndex: 30 + b.z }} onPointerDown={() => focusBatch(b.id)} role="dialog" aria-label={`Batch ${b.seq}`}>
      <header className="job-head" onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={() => (drag.current = null)}>
        <span className={`job-dot ${cls}`} />
        <span className="job-status">{batchStatusText(b)}</span>
        <span className="job-title">
          Batch {b.seq} · {b.items.length} files{b.lanes.length > 1 ? ` on ${b.lanes.length} GPUs` : ""}
        </span>
        <span className="spacer" />
        <button className="icon" title="Minimize" onClick={() => updateBatch(b.id, () => ({ minimized: true }))}>
          –
        </button>
        <button className="icon" title={b.running ? "Stop the batch first" : "Close"} disabled={b.running} onClick={() => removeBatch(b.id)}>
          ×
        </button>
      </header>
      <div className="job-body">
        <div className={`job-progress ${cls}`}>
          <div className="bar" style={{ width: `${(c.finished / Math.max(1, b.items.length)) * 100}%` }} />
          <span>
            {c.finished} of {b.items.length} · {c.done} done{c.failed ? ` · ${c.failed} failed` : ""}
            {c.skipped ? ` · ${c.skipped} skipped` : ""}
          </span>
        </div>
        <div className="batch-items">
          {b.items.map((it, i) => {
            const job = it.jobId ? jobs.find((j) => j.id === it.jobId) : undefined;
            const pct = it.state === "running" && job && Number.isFinite(job.progress) ? `${Math.round(job.progress * 100)}%` : ITEM_TEXT[it.state] || "running";
            const out = it.outputs?.[0] ? splitPath(it.outputs[0]).name : "";
            return (
              <button
                key={i}
                className={`batch-row ${it.state}`}
                disabled={!job}
                onClick={() => job && focusJob(job.id)}
                title={[it.path, ...(it.outputs ?? []).map((o) => `→ ${o}`), it.error ?? "", job ? "Click: show the job" : ""].filter(Boolean).join("\n")}
              >
                <span className={`job-dot ${ITEM_DOT[it.state]}`} />
                <span className="batch-name">{splitPath(it.path).name}</span>
                <span className="batch-detail muted">{it.error ? <span className="error-text">{it.error.split("\n").pop()}</span> : out ? `→ ${out}` : ""}</span>
                <span className="batch-lane muted">{laneName(it.lane)}</span>
                <span className="batch-state">{pct}</span>
              </button>
            );
          })}
        </div>
      </div>
      <footer className="job-foot">
        <span className="muted small">Click a file to see its job.</span>
        <span className="spacer" />
        {b.running ? (
          <button className="danger" disabled={b.stopping} onClick={() => void stopBatch(b.id)} title="Start no more files and stop the running ones">
            {b.stopping ? "Stopping…" : "■ Stop batch"}
          </button>
        ) : (
          <button className="primary" onClick={() => removeBatch(b.id)}>
            Close
          </button>
        )}
      </footer>
    </section>
  );
}
