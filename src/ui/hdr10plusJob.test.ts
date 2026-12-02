import { describe, expect, it } from "vitest";
import type { GEdge, GNode, Graph, InputOptions, NodeData, ProbeResult } from "../model/types";
import { newHdr10PlusData, newInputData, newMuxerData } from "../nodes/defs";
import { encoder, pushNode } from "../test/fixtures";
import { serialize } from "../serializer";
import { hdr10plusPlan } from "../serializer/hdr10plus";
import type { JobStep } from "../store/graph";
import type { Hdr10PlusAnalyseResult } from "../ipc/ffmpeg";
import { hdr10plusSteps, middleEllipsis, runHdr10PlusJob, type MergedMeasure, type StepIpc } from "./hdr10plusJob";

const PROBE: ProbeResult = {
  format: { duration: "10" },
  streams: [
    { index: 0, codec_type: "video", codec_name: "hevc", width: 1920, height: 1080, pix_fmt: "yuv420p10le", avg_frame_rate: "24" },
    { index: 1, codec_type: "audio", codec_name: "aac" },
  ],
};

function graph(crop = "auto", copy = false): Graph {
  const nodes: GNode[] = [];
  const edges: GEdge[] = [];
  const add = (id: string, d: NodeData) => pushNode(nodes, edges, id, d);
  const link = (s: string, sh: string, t: string, th: string) => edges.push({ id: `${s}.${sh}>${t}.${th}`, source: s, sourceHandle: sh, target: t, targetHandle: th });
  add("in", { ...newInputData("in.mkv"), probe: PROBE, options: { ...newInputData("").options } as InputOptions });
  add("enc", encoder("video", "libx265"));
  add("hdr", { ...newHdr10PlusData(), crop });
  add("mux", newMuxerData("out.mkv"));
  link("in", "f0", "enc", "in");
  link(copy ? "in" : "enc", copy ? "p0" : "out", "hdr", "in");
  link("in", "f0", "hdr", "frames");
  link("hdr", "out", "mux", "s0");
  return { nodes, edges };
}

/** Fake IPC that records calls; `fail` makes that step reject. */
function fakeIpc(opts: { fail?: string; slowAnalyse?: boolean } = {}) {
  const calls: string[] = [];
  const cancelled: string[] = [];
  const pending = new Map<string, () => void>();
  /** "job:analyse:hdr" → "analyse:hdr", "job:extract:mux:0" → "extract" */
  const kind = (id: string) => {
    const [, k, n] = id.split(":");
    return k === "crop" || k === "analyse" ? `${k}:${n}` : k;
  };
  const ipc: StepIpc = {
    async runJob(id, args, h) {
      calls.push(`ffmpeg ${kind(id)}`);
      setTimeout(() => h.onDone(opts.fail !== kind(id), opts.fail === kind(id) ? 1 : 0), 0);
      void args;
    },
    async crop(id) {
      calls.push(kind(id));
      return { crop: { w: 1920, h: 800, x: 0, y: 140 }, width: 1920, height: 1080, usable: 20, sampled: 24 };
    },
    async analyse(id, req, p) {
      calls.push(`${kind(id)} ${req.args.join(" ").includes("crop=1920:800:0:140") ? "cropped" : "full"}`);
      if (opts.fail === "analyse") throw new Error("ffmpeg failed during the analysis");
      if (opts.slowAnalyse) await new Promise<void>((_, reject) => pending.set(id, () => reject(new Error("cancelled"))));
      p(240, 240);
      return { frames: 240, scenes: 3, width: 960, height: 400 };
    },
    async inject(id) {
      calls.push(kind(id));
      return { frames: 240, metadata: 240 };
    },
    async cancel(id) {
      cancelled.push(kind(id));
      pending.get(id)?.();
    },
    async removeTempFiles(paths) {
      calls.push(`rm ${paths.length}`);
    },
  };
  return { ipc, calls, cancelled };
}

/**
 * Runs the job with `encode` as ffmpeg's result. Like Rust's hdr10plus_encode, an analysis on the
 * encode reads until ffmpeg ends: it is cancelled after a stop and fails when ffmpeg failed.
 */
function run(g: Graph, ipc: StepIpc, encode: () => Promise<boolean>, stopped = () => false) {
  const plan = hdr10plusPlan(g, serialize(g));
  let steps: JobStep[] = hdr10plusSteps(plan, (n) => n);
  const log: string[] = [];
  const commands: string[] = [];
  const merged: MergedMeasure[] = [];
  let encodeStopped = false;
  const p = runHdr10PlusJob({
    jobId: "job",
    graph: g,
    plan,
    ipc,
    encode: (m) => {
      commands.push(m ? "Encode + measure HDR10+" : "Encode");
      const ok = encode();
      if (!m) return { ok };
      merged.push(m);
      const measured = new Promise<Hdr10PlusAnalyseResult>((resolve, reject) => {
        const a = ipc.analyse(m.stepId, { args: m.args, ...m.req }, m.onProgress);
        a.catch(reject);
        void ok.then((o) => (stopped() || encodeStopped ? reject(new Error("cancelled")) : !o ? reject(new Error("the encode failed; see the log")) : a.then(resolve, reject)));
      });
      return { ok, measured };
    },
    stopEncode: async () => void (encodeStopped = true),
    stopped,
    onStop: () => undefined,
    setStep: (key, patch) => (steps = steps.map((s) => (s.key === key ? { ...s, ...patch } : s))),
    log: (l) => log.push(l),
    command: (label) => commands.push(label),
  });
  return { p, steps: () => steps, log, commands, merged, encodeStopped: () => encodeStopped };
}

describe("runHdr10PlusJob", () => {
  it("finds the bars, measures the cropped picture on the encode, then injects and remuxes", async () => {
    const f = fakeIpc();
    const r = run(graph(), f.ipc, async () => true);
    expect(await r.p).toBe("success");
    expect(f.calls).toEqual(["crop:hdr", "analyse:hdr cropped", "ffmpeg extract", "inject", "ffmpeg remux", "rm 4"]);
    // one ffmpeg: the job's Output, then the y4m pipe
    expect(r.merged).toHaveLength(1);
    expect(r.merged[0].args).toContain("out.hdr10plus-tmp.mkv");
    expect(r.merged[0].args[r.merged[0].args.length - 1]).toBe("pipe:1");
    expect(r.merged[0].req.total).toBe(240);
    expect(r.steps().map((s) => [s.key, s.state])).toEqual([
      ["crop:hdr", "done"],
      ["analyse:hdr", "done"],
      ["encode", "done"],
      ["write:mux", "done"],
    ]);
    expect(r.steps()[0].detail).toBe("1920×800 at 0,140 (20 of 24 frames usable)");
    // every command it starts is recorded, in order
    expect(r.commands.filter((c) => !c.startsWith("Black bars"))).toEqual(["Encode + measure HDR10+", "Extract out.hdr10plus-tmp.v0.mp4", "Final file out.mkv"]);
    expect(r.commands.filter((c) => c.startsWith("Black bars")).length).toBeGreaterThan(0);
  });

  it("measures a stream copy after the encode, from the copied stream, extracting it once", async () => {
    const f = fakeIpc();
    const r = run(graph("auto", true), f.ipc, async () => {
      await new Promise((res) => setTimeout(res, 5));
      f.calls.push("encoded");
      return true;
    });
    expect(await r.p).toBe("success");
    // the bars come from the Input while encoding; the copy is measured once it exists
    expect(f.calls).toEqual(["crop:hdr", "encoded", "ffmpeg extract", "analyse:hdr cropped", "inject", "ffmpeg remux", "rm 4"]);
    expect(r.merged).toEqual([]);
    expect(r.commands[0]).toBe("Encode");
    expect(r.steps().every((s) => s.state === "done")).toBe(true);
  });

  it("skips the bar detection when the crop is set", async () => {
    const f = fakeIpc();
    expect(await run(graph("none"), f.ipc, async () => true).p).toBe("success");
    expect(f.calls[0]).toBe("analyse:hdr full");
  });

  it("stops the encode when the analysis fails, and cleans up", async () => {
    const f = fakeIpc({ fail: "analyse" });
    let release!: (ok: boolean) => void;
    const r = run(graph(), f.ipc, () => new Promise((res) => (release = res)));
    // the encode ends once it was asked to stop
    setTimeout(() => release(true), 10);
    expect(await r.p).toBe("failed");
    expect(r.encodeStopped()).toBe(true);
    expect(f.calls).not.toContain("inject");
    expect(f.calls[f.calls.length - 1]).toBe("rm 4");
    expect(r.steps().find((s) => s.key === "analyse:hdr")).toMatchObject({ state: "failed", detail: "ffmpeg failed during the analysis" });
    expect(r.log).toContain("✖ ffmpeg failed during the analysis");
  });

  it("fails when the encode fails, stopping the analysis", async () => {
    const f = fakeIpc({ slowAnalyse: true });
    const r = run(graph(), f.ipc, async () => {
      await new Promise((res) => setTimeout(res, 5));
      return false;
    });
    expect(await r.p).toBe("failed");
    // the analysis on the encode ends with it; the failure is the encode's
    expect(r.steps().find((s) => s.key === "analyse:hdr")?.state).toBe("cancelled");
    expect(r.steps().find((s) => s.key === "encode")?.state).toBe("failed");
    expect(r.log).toContain("✖ The encode failed; see the log.");
  });

  it("reports a stop by the user as cancelled", async () => {
    const f = fakeIpc({ slowAnalyse: true });
    let stopped = false;
    const r = run(graph(), f.ipc, async () => {
      stopped = true; // the user clicked Stop: ffmpeg finalizes and exits normally
      return true;
    }, () => stopped);
    expect(await r.p).toBe("cancelled");
    expect(f.calls).not.toContain("inject");
    expect(r.steps().find((s) => s.key === "encode")?.state).toBe("cancelled");
  });

  it("fails when the final remux fails", async () => {
    const f = fakeIpc({ fail: "remux" });
    const r = run(graph("none"), f.ipc, async () => true);
    expect(await r.p).toBe("failed");
    expect(r.steps().find((s) => s.key === "write:mux")?.state).toBe("failed");
    expect(f.calls[f.calls.length - 1]).toBe("rm 4");
  });
});

describe("middleEllipsis", () => {
  it("keeps the first and last 10 characters of a long name", () => {
    expect(middleEllipsis("Harry Potter 1 and the Philosopher's Stone UHDBD HDR10+.mkv")).toBe("Harry Pott…HDR10+.mkv");
  });
  it("leaves short names alone", () => {
    expect(middleEllipsis("short name.mkv")).toBe("short name.mkv");
    expect(middleEllipsis("a".repeat(21))).toBe("a".repeat(21));
  });
});
