// The batch queue: workers (lanes × parallel) take the next file from one shared list, so a lane
// that finishes early takes more files. The file after the one taken is prepared (probe, bars …)
// while it encodes. Pure apart from the injected deps, for tests.
import type { BatchItem } from "../store/graph";
import { pathKey, type Prepared } from "./prepare";
import { keepExistingPaths } from "../model/outputName";

export interface QueueDeps {
  prepare: (index: number) => Promise<Prepared>;
  exists: (paths: string[]) => Promise<boolean[]>;
  /** Runs a prepared file on lane `lane`; calls `started` with the job id, resolves when the job has ended. */
  run: (p: Prepared, lane: number, started: (jobId: string) => void) => Promise<{ jobId?: string; result: "success" | "failed" | "cancelled"; error?: string }>;
  update: (index: number, patch: Partial<BatchItem>) => void;
  stopped: () => boolean;
}

export interface QueueOptions {
  /** Number of lanes (GPUs, or 1). */
  lanes: number;
  /** Jobs at the same time per lane. */
  parallel: number;
}

const DONE: BatchItem["state"][] = ["done", "failed", "skipped", "cancelled"];

export async function runQueue(paths: string[], opts: QueueOptions, deps: QueueDeps): Promise<void> {
  const n = paths.length;
  const states: BatchItem["state"][] = paths.map(() => "queued");
  const update = (i: number, patch: Partial<BatchItem>) => {
    if (patch.state) states[i] = patch.state;
    deps.update(i, patch);
  };
  const prepared = new Map<number, Promise<Prepared>>();
  const prep = (i: number): Promise<Prepared> | undefined => {
    if (i >= n || deps.stopped()) return undefined;
    let p = prepared.get(i);
    if (!p) {
      update(i, { state: "preparing" });
      p = deps
        .prepare(i)
        .catch((e) => ({ path: paths[i], error: String(e) }) as Prepared)
        .then((r) => {
          if (states[i] === "preparing") update(i, { state: "ready" });
          return r;
        });
      prepared.set(i, p);
    }
    return p;
  };
  const inputs = new Set(paths.map(pathKey));
  const claimed = new Map<string, number>();
  let next = 0;

  const worker = async (lane: number) => {
    while (!deps.stopped()) {
      const i = next++;
      if (i >= n) return;
      const p = await prep(i);
      void prep(next);
      if (!p || deps.stopped()) return;
      if (p.error) {
        update(i, { state: "failed", error: p.error });
        continue;
      }
      const outs = p.ser.outputs.map((o) => o.path);
      const other = outs.map((o) => claimed.get(pathKey(o))).find((x) => x !== undefined);
      if (other !== undefined) {
        update(i, { state: "failed", outputs: outs, error: `Writes the same file as ${base(paths[other])}.` });
        continue;
      }
      if (outs.some((o) => inputs.has(pathKey(o)))) {
        update(i, { state: "failed", outputs: outs, error: "Would overwrite another file of the batch." });
        continue;
      }
      for (const o of outs) claimed.set(pathKey(o), i);
      // Outputs with Overwrite off: an existing file skips the item
      const keep = keepExistingPaths(p.graph, p.ser.outputs);
      if (keep.length) {
        const ex = await deps.exists(keep).catch(() => keep.map(() => false));
        if (ex.some(Boolean)) {
          update(i, { state: "skipped", outputs: outs, error: "The output exists (Overwrite is off)." });
          continue;
        }
      }
      if (deps.stopped()) return;
      update(i, { state: "running", outputs: outs, lane });
      const r = await deps.run(p, lane, (jobId) => update(i, { jobId })).catch((e) => ({ result: "failed" as const, error: String(e), jobId: undefined }));
      update(i, { state: r.result === "success" ? "done" : r.result, error: r.error, ...(r.jobId ? { jobId: r.jobId } : {}) });
    }
  };

  const lanes = Math.max(1, opts.lanes);
  const parallel = Math.max(1, Math.round(opts.parallel));
  await Promise.all(Array.from({ length: lanes * parallel }, (_, k) => worker(k % lanes)));
  // stopped: what never ran
  for (let i = 0; i < n; i++) if (!DONE.includes(states[i]) && states[i] !== "running") update(i, { state: "cancelled" });
}

const base = (p: string) => p.split(/[\\/]/).pop() ?? p;
