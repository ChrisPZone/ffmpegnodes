// A batch through the real ffmpeg: two files with different stream layouts, one graph with a
// Stream Selector and an automatic Output name. Opt-in:  FFMPEG_E2E=1 pnpm test
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { GEdge, GNode, Graph, NodeData, ProbeResult } from "../model/types";
import { newInputData, newMuxerData, newSelectorData, normalizeMuxerSlots } from "../nodes/defs";
import { SELECTOR_FRAMES, SELECTOR_IN, SELECTOR_PACKETS, STREAMS_PAD } from "../model/selectors";
import { encoder, pushNode } from "../test/fixtures";
import { prepareItem, type PrepareIpc } from "./prepare";
import { runQueue } from "./queue";
import { canMoveGpu, onGpu } from "./gpu";
import { serialize } from "../serializer";

const ENABLED = !!process.env.FFMPEG_E2E;

function run(cmd: string, args: string[]) {
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${cmd} failed (${r.status}):\n${r.stderr.slice(-2000)}`);
  return r.stdout;
}
const probe = (path: string, inputArgs: string[] = []) => JSON.parse(run("ffprobe", ["-v", "error", ...inputArgs, "-show_streams", "-show_format", "-of", "json", path])) as ProbeResult;

const ipc: PrepareIpc = {
  probe: async (path, args) => probe(path, args),
  listDir: async (dir) => readdirSync(dir),
  exrChannels: async () => {
    throw new Error("no EXR here");
  },
  detectLetterbox: async () => {
    throw new Error("no letterbox node here");
  },
};

describe.skipIf(!ENABLED)("batch through real ffmpeg", () => {
  let dir = "";
  const files: string[] = [];

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "ffmpegnodes-batch-"));
    const v = ["-f", "lavfi", "-i", "testsrc2=size=320x240:rate=25:duration=1"];
    const tone = (layout: string) => ["-f", "lavfi", "-i", `sine=frequency=440:duration=1,aformat=channel_layouts=${layout}`];
    // a: video + English stereo; b: video + German 5.1 + English stereo (English is stream #2 here)
    const a = join(dir, "a.mkv");
    run("ffmpeg", ["-v", "error", "-y", ...v, ...tone("stereo"), "-map", "0", "-map", "1", "-c:v", "libx264", "-c:a", "aac", "-metadata:s:a:0", "language=eng", a]);
    const b = join(dir, "b.mkv");
    run("ffmpeg", ["-v", "error", "-y", ...v, ...tone("5.1"), ...tone("stereo"), "-map", "0", "-map", "1", "-map", "2", "-c:v", "libx264", "-c:a", "aac", "-metadata:s:a:0", "language=ger", "-metadata:s:a:1", "language=eng", b]);
    files.push(a, b);
  });
  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("encodes every file with the stream the selector picks and an automatic name", async () => {
    const nodes: GNode[] = [];
    const edges: GEdge[] = [];
    const add = (id: string, data: NodeData) => pushNode(nodes, edges, id, data);
    const link = (source: string, sourceHandle: string, target: string, targetHandle = "in") => {
      const t = nodes.find((n) => n.id === target)!;
      if (t.data.kind === "muxer") targetHandle = t.data.slots[t.data.slots.length - 1].id;
      edges.push({ id: `e${edges.length}`, source, sourceHandle, target, targetHandle });
      if (t.data.kind === "muxer") t.data = normalizeMuxerSlots(t.data, t.id, edges) ?? t.data;
    };
    add("in", { ...newInputData(files[0]), probe: probe(files[0]), batch: { items: [join(dir, "*.mkv")] } });
    add("sv", newSelectorData("video"));
    add("sa", { ...newSelectorData("audio"), languages: "eng" });
    add("enc", encoder("video", "libx264"));
    add("out", newMuxerData());
    link("in", STREAMS_PAD, "sv", SELECTOR_IN);
    link("in", STREAMS_PAD, "sa", SELECTOR_IN);
    link("sv", SELECTOR_FRAMES, "enc");
    link("enc", "out", "out");
    link("sa", SELECTOR_PACKETS, "out");
    const graph: Graph = { nodes, edges };

    const states: string[] = files.map(() => "queued");
    const outputs: string[][] = files.map(() => []);
    await runQueue(files, { lanes: 1, parallel: 1, existing: "overwrite" }, {
      prepare: (i) => prepareItem(graph, "in", files[i], ipc),
      exists: async (ps) => ps.map((p) => existsSync(p)),
      run: async (p) => {
        run("ffmpeg", ["-v", "error", "-y", ...p.ser.args]);
        return { result: "success" };
      },
      update: (i, patch) => {
        if (patch.state) states[i] = patch.state;
        if (patch.outputs) outputs[i] = patch.outputs;
      },
      stopped: () => false,
    });
    expect(states).toEqual(["done", "done"]);
    expect(outputs.map((o) => o[0])).toEqual([join(dir, "a recode.mkv"), join(dir, "b recode.mkv")]);
    for (const o of outputs) {
      const audio = probe(o[0]).streams.filter((s) => s.codec_type === "audio");
      expect(audio).toHaveLength(1);
      expect(audio[0]).toMatchObject({ channels: 2, tags: { language: "eng" } });
    }
  }, 60_000);

  it.skipIf(!process.env.FFMPEG_E2E_NVENC)("runs a CUDA + nvenc graph on an explicit GPU lane", async () => {
    const nodes: GNode[] = [];
    const edges: GEdge[] = [];
    pushNode(nodes, edges, "in", { ...newInputData(files[0]), probe: probe(files[0]), options: { ...newInputData("").options, hwaccel: "cuda" } });
    pushNode(nodes, edges, "enc", encoder("video", "hevc_nvenc"));
    const out = newMuxerData(join(dir, "gpu.mkv"));
    pushNode(nodes, edges, "out", out);
    edges.push({ id: "e0", source: "in", sourceHandle: "f0", target: "enc", targetHandle: "in" });
    edges.push({ id: "e1", source: "enc", sourceHandle: "out", target: "out", targetHandle: out.slots[0].id });
    const graph: Graph = { nodes, edges };
    expect(canMoveGpu(graph, serialize(graph))).toBe(true);
    const { ser } = onGpu(graph, 0);
    expect(ser.args.join(" ")).toContain("-hwaccel_device 0");
    run("ffmpeg", ["-v", "error", "-y", ...ser.args]);
    expect(probe(join(dir, "gpu.mkv")).streams[0]).toMatchObject({ codec_name: "hevc" });
  }, 60_000);
});
