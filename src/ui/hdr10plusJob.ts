// The steps of a job with HDR10+ streams around the normal encode (see serializer/hdr10plus.ts):
//   [black bars] → encode + measure, in one ffmpeg   (the first node that measures encoded frames:
//                  (Outputs with HDR10+ go to temp     its frames are split off to a y4m on stdout,
//                  files)                              so they are decoded once)
//   other nodes: [black bars] → measure, next to it
//   (a stream copy is measured after the encode, from the copied stream: extract → measure)
//   per such Output: extract → inject → final file
// A failed or stopped step stops the others. Temp files are deleted at the end in any case.
// IPC comes in as `StepIpc`, so the order of things can be tested without Tauri.
import type { Graph } from "../model/types";
import type { Hdr10PlusAnalyseResult, Hdr10PlusCropResult, Hdr10PlusInjectResult, JobHandlers } from "../ipc/ffmpeg";
import { analysisCommand, copyAnalysisCommand, cropCommands, encodeMeasureCommand, type Crop, type Hdr10PlusPlan } from "../serializer/hdr10plus";
import type { JobStep } from "../store/graph";

export interface StepIpc {
  runJob(stepId: string, args: string[], h: JobHandlers): Promise<void>;
  crop(stepId: string, commands: string[][], blackLevel: number, onProgress: Progress): Promise<Hdr10PlusCropResult>;
  analyse(stepId: string, req: { args: string[]; total?: number; options: Record<string, unknown>; jsonOut: string }, onProgress: Progress): Promise<Hdr10PlusAnalyseResult>;
  inject(stepId: string, req: { input: string; output: string; jsonPath: string; maxLeadIn: number }, onProgress: Progress): Promise<Hdr10PlusInjectResult>;
  cancel(stepId: string): Promise<void>;
  removeTempFiles(paths: string[]): Promise<void>;
}

type Progress = (done: number, total?: number) => void;

/** An analysis that rides on the encode: its y4m is the encode's last Output (`encodeMeasureCommand`). */
export interface MergedMeasure {
  /** The encode command with the y4m Output, without the run options (progress must go to stderr). */
  args: string[];
  /** Where the analysis reports its progress. */
  stepId: string;
  req: { total?: number; options: Record<string, unknown>; jsonOut: string };
  onProgress: Progress;
}

/** `hdr10plusEncode`'s error when ffmpeg itself failed: that is the encode's failure, not the analysis's. */
export const isEncodeFailure = (e: unknown) => /^the encode failed/.test(e instanceof Error ? e.message : String(e));

export interface Hdr10PlusJobCtx {
  jobId: string;
  graph: Graph;
  plan: Hdr10PlusPlan;
  ipc: StepIpc;
  /**
   * Runs the main ffmpeg command (and records it); `ok` resolves with its success once it has
   * ended. With `merged` it also measures (`measured`, see `hdr10plusEncode`).
   */
  encode: (merged?: MergedMeasure) => { ok: Promise<boolean>; measured?: Promise<Hdr10PlusAnalyseResult> };
  /** Stops the main ffmpeg command (when another step failed). */
  stopEncode: () => Promise<void>;
  /** The user clicked Stop. */
  stopped: () => boolean;
  /** Called with a function that stops every running step; the job's Stop button calls it. */
  onStop: (stopAll: () => Promise<void>) => void;
  setStep: (key: string, patch: Partial<JobStep>) => void;
  log: (line: string) => void;
  /** Records an ffmpeg command the job starts (shown in its popup and the log). */
  command: (label: string, args: string[], group?: string) => void;
}

const base = (p: string) => p.split(/[\\/]/).pop() ?? p;

/** Shortens a long name in the middle, so its start and end (prefix, suffix, extension) stay visible. */
export function middleEllipsis(s: string, head = 10, tail = 10): string {
  const chars = [...s];
  return chars.length <= head + tail + 1 ? s : `${chars.slice(0, head).join("")}…${chars.slice(-tail).join("")}`;
}

/** The rows shown in the job popup, before anything ran. */
export function hdr10plusSteps(plan: Hdr10PlusPlan, label: (nodeId: string) => string): JobStep[] {
  const steps: JobStep[] = [];
  const many = plan.analyses.length > 1;
  for (const a of plan.analyses) {
    if (!a.analyse) continue;
    const who = many ? ` (${label(a.nodeId)})` : "";
    if (a.crop === "auto") steps.push({ key: `crop:${a.nodeId}`, label: `Find black bars${who}`, state: "waiting" });
    steps.push({ key: `analyse:${a.nodeId}`, label: `Measure HDR10+${who}`, state: "waiting" });
  }
  steps.push({ key: "encode", label: "Encode", state: "waiting" });
  for (const o of plan.outputs) steps.push({ key: `write:${o.muxerId}`, label: `Add HDR10+ → ${middleEllipsis(base(o.finalPath))}`, title: o.finalPath, state: "waiting" });
  return steps;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const isCancel = (e: unknown) => /cancel/i.test(errText(e));

export async function runHdr10PlusJob(ctx: Hdr10PlusJobCtx): Promise<"success" | "failed" | "cancelled"> {
  const { plan, ipc } = ctx;
  const active = new Set<string>();
  const stopAll = async () => {
    await Promise.all([...active].map((id) => ipc.cancel(id).catch(() => undefined)));
  };
  ctx.onStop(stopAll);
  let outcome: "failed" | "cancelled" | undefined;
  const abort = async (why: "failed" | "cancelled", e?: unknown) => {
    if (outcome) return;
    outcome = why;
    if (why === "failed" && e !== undefined) ctx.log(`✖ ${errText(e)}`);
    await stopAll();
    await ctx.stopEncode();
  };

  /** Runs `fn` under a fresh step id, so Stop can reach it. */
  const sub = async <T>(name: string, fn: (id: string) => Promise<T>): Promise<T> => {
    // nothing new starts once the job is stopping
    if (outcome || ctx.stopped()) throw new Error("cancelled");
    const id = `${ctx.jobId}:${name}`;
    active.add(id);
    try {
      return await fn(id);
    } finally {
      active.delete(id);
    }
  };
  const ffmpeg = (id: string, label: string, args: string[]) =>
    new Promise<void>((resolve, reject) => {
      ctx.command(label, args);
      const tail: string[] = [];
      ipc
        .runJob(id, args, {
          onProgress: () => undefined,
          onLog: (line) => {
            ctx.log(line);
            tail.push(line);
            if (tail.length > 5) tail.shift();
          },
          onDone: (ok, code) => (ok ? resolve() : reject(new Error(`ffmpeg exited with code ${code ?? "?"}${tail.length ? `: ${tail.join(" ")}` : ""}`))),
        })
        .catch(reject);
    });
  /** A displayed step: state and errors go to its row. */
  const step = async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    ctx.setStep(key, { state: "running", progress: 0 });
    try {
      const r = await fn();
      ctx.setStep(key, { state: "done", progress: 1 });
      return r;
    } catch (e) {
      const cancelled = ctx.stopped() || (!!outcome && isCancel(e));
      ctx.setStep(key, { state: cancelled ? "cancelled" : "failed", detail: cancelled ? undefined : errText(e) });
      throw e;
    }
  };
  const progressOf = (key: string, from = 0, to = 1): Progress => (done, total) =>
    ctx.setStep(key, { progress: total ? from + ((to - from) * done) / total : undefined, detail: total ? undefined : `${done} frames` });

  type Analysis = Hdr10PlusPlan["analyses"][number];
  /** Extracted streams, so a stream copied out for its analysis is not copied out again. */
  const extracted = new Set<string>();
  const extract = async (path: string, args: string[], name: string) => {
    if (extracted.has(path)) return;
    await sub(name, (id) => ffmpeg(id, `Extract ${base(path)}`, args));
    extracted.add(path);
  };

  // ---- black bars (per node), from the Input, while encoding
  const findCrop = async (a: Analysis): Promise<Crop | undefined> => {
    let crop: Crop | undefined = typeof a.crop === "object" ? a.crop : undefined;
    if (a.crop === "auto") {
      const key = `crop:${a.nodeId}`;
      const r = await step(key, async () => {
        const cc = cropCommands(ctx.graph, a.nodeId);
        if (cc.error) throw new Error(cc.error);
        cc.commands.forEach((c, i) => ctx.command(`Black bars (frame ${i + 1} of ${cc.commands.length})`, c, key));
        return sub(key, (id) => ipc.crop(id, cc.commands, a.blackLevel, progressOf(key)));
      });
      if (r.warning) ctx.log(`HDR10+: ${r.warning}`);
      crop = r.crop ?? undefined;
      const text = crop ? `${crop.w}×${crop.h} at ${crop.x},${crop.y}` : "none";
      ctx.setStep(key, { detail: `${text} (${r.usable} of ${r.sampled} frames usable)` });
      ctx.log(`HDR10+: picture area ${text} of ${r.width}×${r.height}`);
    }
    return crop;
  };

  // ---- measure (per node): encoded frames while encoding, a stream copy after it
  const measure = async (a: Analysis, crop: Crop | undefined) => {
    const key = `analyse:${a.nodeId}`;
    const r = await step(key, async () => {
      if (a.fromCopy) await extract(a.fromCopy.extracted, a.fromCopy.extractArgs, `extract:${a.nodeId}`);
      const c = a.fromCopy ? copyAnalysisCommand(ctx.graph, a.nodeId, a.fromCopy.extracted, crop) : analysisCommand(ctx.graph, a.nodeId, crop);
      if (c.error) throw new Error(c.error);
      ctx.command("Measure HDR10+", c.args);
      const total = c.durationSec && c.fps ? Math.round(c.durationSec * c.fps) : undefined;
      return sub(key, (id) => ipc.analyse(id, { args: c.args, total, options: { ...a.options }, jsonOut: a.jsonPath }, progressOf(key)));
    });
    ctx.setStep(key, { detail: `${r.frames} frames, ${r.scenes} scenes` });
    ctx.log(`HDR10+: measured ${r.frames} frames (${r.scenes} scenes) → ${a.jsonPath}`);
  };

  const fail = (e: unknown) => abort(ctx.stopped() ? "cancelled" : "failed", e);
  const analyses = plan.analyses.filter((a) => a.analyse);

  // the first node that measures encoded frames rides on the encode; it needs its crop first
  const first = analyses.find((a) => !a.fromCopy);
  let merged: { a: Analysis; crop: Crop | undefined; cmd: ReturnType<typeof encodeMeasureCommand> } | undefined;
  let firstCrop: Promise<Crop | undefined> | undefined;
  if (first) {
    firstCrop = findCrop(first);
    let crop: Crop | undefined;
    try {
      crop = await firstCrop;
    } catch (e) {
      await fail(e);
    }
    if (!outcome && !ctx.stopped()) {
      const cmd = encodeMeasureCommand(ctx.graph, first.nodeId, crop);
      if (cmd.error) ctx.log(`HDR10+: measuring in a separate ffmpeg (${cmd.error})`);
      else merged = { a: first, crop, cmd };
    }
  }

  if (outcome || ctx.stopped()) {
    if (!outcome) outcome = "cancelled";
    ctx.setStep("encode", { state: "cancelled" });
  } else {
    ctx.setStep("encode", { state: "running" });
    const key = merged && `analyse:${merged.a.nodeId}`;
    const run = ctx.encode(
      merged && key
        ? {
            args: merged.cmd.args,
            stepId: `${ctx.jobId}:${key}`,
            req: { total: merged.cmd.durationSec && merged.cmd.fps ? Math.round(merged.cmd.durationSec * merged.cmd.fps) : undefined, options: { ...merged.a.options }, jsonOut: merged.a.jsonPath },
            onProgress: progressOf(key),
          }
        : undefined,
    );
    // the analysis on the encode: a failure of ffmpeg itself is reported as the encode's
    const measuredMerged = merged && key && run.measured
      ? step(key, () => run.measured!)
          .then((r) => {
            ctx.setStep(key, { detail: `${r.frames} frames, ${r.scenes} scenes` });
            ctx.log(`HDR10+: measured ${r.frames} frames (${r.scenes} scenes) → ${merged!.a.jsonPath}`);
          })
          .catch((e) => (isEncodeFailure(e) ? ctx.setStep(key, { state: "cancelled", detail: undefined }) : fail(e)))
      : undefined;
    const encoded = run.ok.then(async (ok) => {
      // a failed analysis stops ffmpeg: let it report first
      await measuredMerged;
      const stopped = ctx.stopped() || outcome;
      ctx.setStep("encode", { state: stopped ? "cancelled" : ok ? "done" : "failed", ...(ok && !stopped ? { progress: 1 } : {}) });
      if (ctx.stopped()) await abort("cancelled");
      else if (!ok) await abort("failed", new Error("The encode failed; see the log."));
    });
    await Promise.all([
      ...analyses
        .filter((a) => a !== merged?.a)
        .map(async (a) => {
          // the first node's crop is known already when it could not ride on the encode
          const crop = a === first ? await firstCrop : await findCrop(a);
          // a stream copy is measured once it has been written
          if (a.fromCopy) {
            await encoded;
            if (outcome || ctx.stopped()) return;
          }
          await measure(a, crop);
        })
        .map((p) => p.catch(fail)),
      measuredMerged,
      encoded,
    ]);
  }
  if (ctx.stopped() && !outcome) outcome = "cancelled";

  // ---- per Output: copy each HDR10+ stream out, add the metadata, write the final file
  if (!outcome) {
    const json = new Map(plan.analyses.map((a) => [a.nodeId, a.jsonPath]));
    try {
      for (const o of plan.outputs) {
        const key = `write:${o.muxerId}`;
        const n = o.streams.length;
        await step(key, async () => {
          for (const [i, s] of o.streams.entries()) {
            const from = (0.9 * i) / n;
            const to = (0.9 * (i + 1)) / n;
            await extract(s.extracted, s.extractArgs, `extract:${o.muxerId}:${s.streamIndex}`);
            ctx.setStep(key, { progress: from + 0.2 * (to - from) });
            ctx.log(`HDR10+: injecting ${json.get(s.nodeId)} into ${s.extracted}`);
            const r = await sub(`inject:${o.muxerId}:${s.streamIndex}`, (id) =>
              ipc.inject(id, { input: s.extracted, output: s.injected, jsonPath: json.get(s.nodeId)!, maxLeadIn: s.maxLeadIn }, progressOf(key, from + 0.2 * (to - from), to)),
            );
            ctx.log(`HDR10+: ${r.frames} frames got metadata`);
            if (r.warning) ctx.log(`HDR10+: ${r.warning}`);
          }
          await sub(`remux:${o.muxerId}`, (id) => ffmpeg(id, `Final file ${base(o.finalPath)}`, o.remuxArgs));
        });
      }
    } catch (e) {
      outcome = ctx.stopped() ? "cancelled" : "failed";
      if (outcome === "failed") ctx.log(`✖ ${errText(e)}`);
    }
  }

  try {
    await ipc.removeTempFiles(plan.tempFiles);
  } catch (e) {
    ctx.log(`Could not delete the temporary files: ${errText(e)}`);
  }
  return outcome ?? "success";
}
