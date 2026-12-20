import * as ipc from "../ipc/ffmpeg";
import type { SerializeResult } from "../serializer";
import { useGraph, type JobState } from "../store/graph";
import { RUN_PREFIX, RUN_PREFIX_STDERR } from "./derived";
import { OutputInfoParser, parseProgress } from "./jobInfo";
import { jobDevices, usesNvidiaGpu, usesVulkan } from "../model/devices";
import { cancelAllPreviews } from "./previews";
import type { GNode, Graph } from "../model/types";
import { hdr10plusPlan, type Hdr10PlusPlan } from "../serializer/hdr10plus";
import { hdr10plusSteps, runHdr10PlusJob } from "./hdr10plusJob";
import { defaultFlavor, formatCommand } from "../serializer/shellQuote";
import { keepExistingPaths } from "../model/outputName";
import { serialize } from "../serializer";
import { finishOutputs, outputFinishes, type FinishIpc, type JobResult, type OutputFinish } from "./finishOutputs";

/** The program a job's ffmpeg commands start: the path from Settings, else ffmpeg from PATH. */
const ffmpegProgram = () => useGraph.getState().settings.ffmpegPath.trim() || "ffmpeg";

/** Records a command a job starts: in its Commands tab and, quoted for this OS's shell, in its log. */
export function addCommand(jobId: string, label: string, args: string[], group?: string) {
  const program = ffmpegProgram();
  const showInLog = !group || !useGraph.getState().jobs.find((j) => j.id === jobId)?.commands?.some((c) => c.group === group);
  useGraph.getState().updateJob(jobId, (j) => ({
    commands: [...(j.commands ?? []), { label, program, args, group }],
    // a step with many commands (black-bar samples) logs only its first
    log: showInLog ? [...j.log, `$ ${formatCommand(program, args, defaultFlavor())}`] : j.log,
  }));
}

const MAX_LOG = 3000;
let seq = 0;

/**
 * Starts ffmpeg as a new job; other jobs keep running. Returns the job id, or undefined if nothing
 * started. `opts.graph` is the graph `ser` came from (default: the editor's); a batch job does not
 * ask about busy outputs, it just doesn't start. The job runs `opts.graph` serialized again with
 * `partFiles`: Outputs are written to `.part` files and renamed when it succeeded.
 */
export async function startRun(shown: SerializeResult, errors: number, opts: { graph?: Graph; batchId?: string } = {}): Promise<string | undefined> {
  const st = useGraph.getState();
  if (errors > 0) {
    st.showToast("Fix the errors in Problems before running.");
    return;
  }
  const graph: Graph = opts.graph ?? { nodes: st.nodes as GNode[], edges: st.edges };
  const ser = serialize(graph, { partFiles: true });
  if (shown.outputs.length === 0 || ser.outputs.length === 0) {
    st.showToast("Nothing to run: connect streams to an Output.");
    return;
  }
  const outputs = ser.outputs.map((o) => o.path);
  const busy = outputs.filter((p) => st.jobs.some((j) => j.running && j.outputs.some((o) => samePath(o, p))));
  if (busy.length && (opts.batchId || !(await ipc.confirmDialog(`Another job is still writing ${busy.join(", ")}.\nRun anyway?`, { title: "Output in use", okLabel: "Run", cancelLabel: "Cancel" })))) return;

  // Outputs with Overwrite off: ask before replacing a file (a batch checks this itself and skips the file)
  if (!opts.batchId) {
    const keep = keepExistingPaths(graph, ser.outputs);
    const exist = keep.length ? await ipc.pathsExist(keep).catch(() => keep.map(() => false)) : [];
    const found = keep.filter((_, i) => exist[i]);
    const what = found.length === 1 ? `${found[0]} already exists` : `These files already exist:\n${found.join("\n")}\n`;
    if (found.length && !(await ipc.confirmDialog(`${what}. Overwrite is off for this Output. Replace anyway?`, { title: "File exists", okLabel: "Replace", cancelLabel: "Cancel" }))) return;
  }

  const n = ++seq;
  // unique across windows: they share the Rust job table
  const id = `job-${Date.now().toString(36)}-${n}-${crypto.randomUUID().slice(0, 6)}`;
  const args = [...RUN_PREFIX, ...ser.args];
  const duration = ser.durationSec;
  const finishes = outputFinishes(graph, ser);
  const inputs = ser.inputOrder.map((nid) => {
    const node = graph.nodes.find((x) => x.id === nid);
    return node?.data.kind === "input" ? node.data.path.trim() : "";
  }).filter(Boolean);
  const devices = jobDevices(graph, ser);
  // GPU names for the popup; the list is otherwise only loaded when a GPU picker is shown
  if (usesNvidiaGpu(devices) && !st.gpusState) void st.loadGpus();
  if (usesVulkan(devices) && !st.vulkanGpusState) void st.loadVulkanGpus();
  // HDR10+ streams: extra steps around the encode (ui/hdr10plusJob.ts)
  const plan = hdr10plusPlan(graph, ser);
  const hdr = plan.outputs.length > 0;
  st.addJob({
    id,
    seq: n,
    running: true,
    progress: duration ? 0 : NaN,
    duration,
    inputs,
    outputs,
    streams: [],
    devices,
    steps: hdr ? hdr10plusSteps(plan, (nid) => `#${plan.analyses.findIndex((a) => a.nodeId === nid) + 1}`) : undefined,
    log: [],
    startedAt: Date.now(),
    z: 0,
    ...(opts.batchId ? { batchId: opts.batchId, minimized: true } : {}),
  });
  // an HDR10+ job records its encode itself: the command may carry the analysis
  if (!hdr) addCommand(id, "Encode", args);
  const patch = (fn: (j: JobState) => Partial<JobState>) => useGraph.getState().updateJob(id, fn);
  const log = (line: string) => patch((j) => ({ log: j.log.length >= MAX_LOG ? [...j.log.slice(-MAX_LOG + 1), line] : [...j.log, line] }));
  // the HDR10+ analysis may be one more Output, a y4m on stdout
  const parser = new OutputInfoParser(ser.outputs.length);
  const handlers = (onDone: (success: boolean, code: number | null) => void): ipc.JobHandlers => ({
    onProgress: (v) => patch(() => parseProgress(v, duration)),
    onLog: (line) =>
      patch((j) => ({
        log: j.log.length >= MAX_LOG ? [...j.log.slice(-MAX_LOG + 1), line] : [...j.log, line],
        ...(parser.feed(line) ? { streams: [...parser.streams] } : {}),
      })),
    onDone,
  });

  if (hdr) {
    void runHdr10Plus(id, graph, plan, args, handlers, patch, log, finishes);
    return id;
  }
  try {
    await ipc.runJob(
      id,
      args,
      st.settings,
      handlers((success, code) => {
        const stopping = !!useGraph.getState().jobs.find((j) => j.id === id)?.stopping;
        log(success ? (stopping ? "■ stopped" : "✔ ffmpeg finished") : `✖ ffmpeg exited with code ${code ?? "?"}`);
        void endJob(id, success && !stopping ? "success" : stopping ? "cancelled" : "failed", finishes, log);
      }),
    );
  } catch (e) {
    log(`✖ ${String(e)}`);
    void endJob(id, "failed", finishes, log);
  }
  return id;
}

/** Stops the HDR10+ steps of a job (analysis, inject …), by job id. */
const stepStoppers = new Map<string, () => Promise<void>>();

async function runHdr10Plus(
  id: string,
  graph: Graph,
  plan: Hdr10PlusPlan,
  args: string[],
  handlers: (onDone: (success: boolean, code: number | null) => void) => ipc.JobHandlers,
  patch: (fn: (j: JobState) => Partial<JobState>) => void,
  log: (line: string) => void,
  finishes: OutputFinish[],
) {
  const settings = useGraph.getState().settings;
  const job = () => useGraph.getState().jobs.find((x) => x.id === id);
  let encodeRunning = false;
  const result = await runHdr10PlusJob({
    jobId: id,
    graph,
    plan,
    ipc: {
      runJob: (stepId, a, h) => ipc.runJob(stepId, a, settings, h),
      crop: (stepId, commands, blackLevel, p) => ipc.hdr10plusCrop(stepId, commands, blackLevel, settings, p),
      analyse: (stepId, req, p) => ipc.hdr10plusAnalyse(stepId, req, settings, p),
      inject: (stepId, req, p) => ipc.hdr10plusInject(stepId, req, p),
      cancel: (stepId) => ipc.cancelJob(stepId),
      removeTempFiles: (paths) => ipc.removeTempFiles(paths),
    },
    encode: (merged) => {
      let measured: Promise<ipc.Hdr10PlusAnalyseResult> | undefined;
      const ok = new Promise<boolean>((resolve) => {
        encodeRunning = true;
        const done = (success: boolean, code: number | null) => {
          encodeRunning = false;
          log(success ? "✔ encode finished" : `✖ ffmpeg exited with code ${code ?? "?"}`);
          resolve(success);
        };
        const failed = (e: unknown) => {
          log(`✖ ${String(e)}`);
          encodeRunning = false;
          resolve(false);
        };
        if (merged) {
          const a = [...RUN_PREFIX_STDERR, ...merged.args];
          addCommand(id, "Encode + measure HDR10+", a);
          measured = ipc.hdr10plusEncode(id, merged.stepId, { args: a, ...merged.req }, settings, handlers(done), merged.onProgress);
          // ffmpeg did not start: no onDone will come
          measured.catch((e) => {
            if (/^Could not start/.test(String(e))) failed(e);
          });
        } else {
          addCommand(id, "Encode", args);
          ipc.runJob(id, args, settings, handlers(done)).catch(failed);
        }
      });
      return { ok, measured };
    },
    stopEncode: async () => {
      if (encodeRunning) await ipc.cancelJob(id);
    },
    stopped: () => !!job()?.stopping,
    onStop: (stopAll) => stepStoppers.set(id, stopAll),
    setStep: (key, p) => patch((j) => ({ steps: j.steps?.map((s) => (s.key === key ? { ...s, ...p } : s)) })),
    log,
    command: (label, a, group) => addCommand(id, label, a, group),
  });
  stepStoppers.delete(id);
  if (result === "cancelled") log("■ stopped (the output was not written)");
  await endJob(id, result, finishes, log);
}

const finishIpc: FinishIpc = { rename: ipc.finishPartFile, remove: ipc.removePartFiles, copyDates: ipc.copyFileDates, exists: ipc.pathsExist };

/** Renames or deletes the job's `.part` files, copies dates, then marks the job ended. */
async function endJob(id: string, ran: JobResult, finishes: OutputFinish[], log: (line: string) => void) {
  const result = await finishOutputs(finishes, ran, finishIpc, log).catch((e) => {
    log(`✖ ${String(e)}`);
    return "failed" as const;
  });
  useGraph.getState().updateJob(id, (j) => ({
    running: false,
    stopping: false,
    endedAt: Date.now(),
    progress: result === "success" ? 1 : j.progress,
    result,
    log: result === "success" ? [...j.log, "✔ finished"] : result === "failed" && ran === "failed" && !j.log.at(-1)?.startsWith("✖") ? [...j.log, "✖ failed"] : j.log,
  }));
}

/** Resolves with the job's result once it has ended. */
export function waitForJob(id: string): Promise<NonNullable<JobState["result"]>> {
  return new Promise((resolve) => {
    const check = () => {
      const j = useGraph.getState().jobs.find((x) => x.id === id);
      if (!j) return "failed" as const;
      return j.running ? undefined : (j.result ?? "failed");
    };
    const now = check();
    if (now) return resolve(now);
    const un = useGraph.subscribe(() => {
      const r = check();
      if (!r) return;
      un();
      resolve(r);
    });
  });
}

/** The last few ffmpeg lines, without our own command, status and "✖ exited" lines; our own errors (a rename …) are kept. */
export function lastErrorLines(log: string[]): string[] {
  return log
    .filter((l) => l.trim() && !/^(\$ |■|✔|⚠|✖ ffmpeg exited|✖ failed$)/.test(l))
    .slice(-3);
}

/** Asks ffmpeg to stop (it finalizes the file, then is killed after 3 s if needed). */
export async function cancelRun(id: string) {
  const j = useGraph.getState().jobs.find((x) => x.id === id);
  if (!j?.running || j.stopping) return;
  useGraph.getState().updateJob(id, () => ({ stopping: true }));
  await Promise.all([ipc.cancelJob(id), stepStoppers.get(id)?.()]);
}

const samePath = (a: string, b: string) => a.replace(/\\/g, "/").toLowerCase() === b.replace(/\\/g, "/").toLowerCase();

const anyRunning = () => useGraph.getState().jobs.some((j) => j.running) || useGraph.getState().batches.some((b) => b.running);

/** Before the app closes with jobs running: ask, then stop them and wait (up to 5 s) for ffmpeg to finish the files. */
export function installCloseGuard() {
  void ipc.guardWindowClose(async () => {
    cancelAllPreviews();
    const running = useGraph.getState().jobs.filter((j) => j.running);
    const batches = useGraph.getState().batches.filter((b) => b.running);
    if (running.length === 0 && batches.length === 0) return true;
    const what = running.length === 0 ? "A batch is" : running.length === 1 ? "A job is" : `${running.length} jobs are`;
    const ok = await ipc.confirmDialog(`${what} still running. Stop and quit?`, {
      title: "Jobs running",
      okLabel: "Stop and quit",
      cancelLabel: "Keep running",
    });
    if (!ok) return false;
    // no batch starts another file
    for (const b of batches) useGraph.getState().updateBatch(b.id, () => ({ stopping: true }));
    await Promise.all(running.map((j) => cancelRun(j.id)));
    const deadline = Date.now() + 5000;
    while (anyRunning() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    return true;
  }, anyRunning);
}
