// Starting and stopping batch runs: the editor graph over every file of its Input's batch list
// (see batch/queue.ts for the order, batch/prepare.ts for the per-file work).
import * as ipc from "../ipc/ffmpeg";
import { batchInput, prepareItem, type PrepareIpc } from "../batch/prepare";
import { runQueue } from "../batch/queue";
import { canMoveGpu, onGpu } from "../batch/gpu";
import { serialize } from "../serializer";
import { useGraph } from "../store/graph";
import type { GNode, Graph } from "../model/types";
import { cancelRun, lastErrorLines, startRun, waitForJob } from "./run";

let seq = 0;

/** The batch list's files (for the Run batch button and the Inspector). */
export async function batchFiles(items: string[]) {
  return ipc.expandBatch(items.filter((x) => x.trim()));
}

/** Runs the editor graph over the batch list. Returns the batch id, or undefined when nothing started. */
export async function startBatch(): Promise<string | undefined> {
  const st = useGraph.getState();
  // a snapshot: editing the graph during the batch doesn't change it
  const graph: Graph = { nodes: st.nodes as GNode[], edges: st.edges };
  const inp = batchInput(graph);
  if (!inp) return;
  let files: string[];
  try {
    files = (await batchFiles(inp.data.batch?.items ?? [])).files;
  } catch (e) {
    st.showToast(String(e));
    return;
  }
  if (!files.length) {
    st.showToast("The batch list names no files.");
    return;
  }
  const settings = st.settings;
  // GPU lanes: a graph on one NVIDIA GPU runs on each of them, one file per GPU at a time
  let lanes: (number | undefined)[] = [undefined];
  if (settings.batchGpuLanes !== false && canMoveGpu(graph, serialize(graph))) {
    await st.loadGpus();
    const gpus = useGraph.getState().gpus ?? [];
    if (gpus.length > 1) lanes = gpus.map((g) => g.index);
  }
  const parallel = Math.max(1, settings.batchParallel ?? 1);
  const what = `${files.length} file${files.length === 1 ? "" : "s"}`;
  const how = lanes.length > 1 ? ` on ${lanes.length} GPUs` : parallel > 1 ? `, ${parallel} at a time` : "";
  if (!(await ipc.confirmDialog(`Run the graph on ${what}${how}?`, { title: "Run batch", okLabel: "Run", cancelLabel: "Cancel" }))) return;

  const id = `batch-${Date.now().toString(36)}-${++seq}-${crypto.randomUUID().slice(0, 6)}`;
  st.addBatch({ id, seq, items: files.map((path) => ({ path, state: "queued" })), lanes, running: true, startedAt: Date.now(), z: 0 });
  const prepIpc: PrepareIpc = {
    probe: (path, args) => ipc.probeFile(path, settings, args),
    listDir: (dir) => ipc.listDir(dir),
    exrChannels: (path) => ipc.exrChannels(path),
    detectLetterbox: (req) => ipc.detectLetterbox(req, settings),
  };
  const batch = () => useGraph.getState().batches.find((b) => b.id === id);
  void runQueue(
    files,
    { lanes: lanes.length, parallel, existing: settings.batchExisting ?? "skip" },
    {
      prepare: (i) => prepareItem(graph, inp.id, files[i], prepIpc, { caps: useGraph.getState().caps, gpus: useGraph.getState().gpus }),
      exists: (paths) => ipc.pathsExist(paths),
      run: async (p, lane, started) => {
        const gpu = lanes[lane];
        const { graph: g, ser } = gpu === undefined ? p : onGpu(p.graph, gpu);
        const jobId = await startRun(ser, 0, { graph: g, batchId: id });
        if (!jobId) return { result: "failed", error: "Another job is writing this output." };
        started(jobId);
        const result = await waitForJob(jobId);
        const log = useGraph.getState().jobs.find((j) => j.id === jobId)?.log ?? [];
        return { jobId, result, error: result === "failed" ? lastErrorLines(log).join("\n") || "ffmpeg failed." : undefined };
      },
      update: (i, patch) => useGraph.getState().updateBatchItem(id, i, patch),
      stopped: () => !!batch()?.stopping,
    },
  ).finally(() => useGraph.getState().updateBatch(id, () => ({ running: false, stopping: false, endedAt: Date.now() })));
  return id;
}

/** Starts no more files and stops the running ones (ffmpeg finalizes them). */
export async function stopBatch(id: string) {
  const st = useGraph.getState();
  const b = st.batches.find((x) => x.id === id);
  if (!b?.running || b.stopping) return;
  st.updateBatch(id, () => ({ stopping: true }));
  await Promise.all(st.jobs.filter((j) => j.batchId === id && j.running).map((j) => cancelRun(j.id)));
}
