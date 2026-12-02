// The commands of an HDR10+ job through the real ffmpeg: the encode to the temp file, the
// analysis and crop-sample commands (10-bit y4m), the extract and the final remux.
// The inject itself is Rust (src-tauri/src/hdr10plus, `FFMPEG_E2E=1 cargo test e2e`); here
// the extracted MP4 stands in for the injected one.
// Opt-in (needs ffmpeg/ffprobe with libx265 on PATH):  FFMPEG_E2E=1 pnpm test
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { GEdge, GNode, Graph, NodeData, ProbeResult } from "../model/types";
import { newHdr10PlusData, newInputData, newMuxerData } from "../nodes/defs";
import { encoder, pushNode } from "../test/fixtures";
import { negotiate } from "../validation/negotiate";
import { validate } from "../validation/diagnostics";
import { analysisCommand, copyAnalysisCommand, cropCommands, encodeMeasureCommand, hdr10plusPlan } from "./hdr10plus";
import { serialize } from "./index";

const ENABLED = !!process.env.FFMPEG_E2E;

function run(cmd: string, args: string[]) {
  const r = spawnSync(cmd, args, { maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error(`${cmd} failed (${r.status}):\n${r.stderr.toString().slice(-2000)}`);
  return r.stdout;
}
const probe = (path: string) => JSON.parse(run("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", path]).toString()) as ProbeResult;
const countPackets = (path: string) =>
  Number(run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-count_packets", "-show_entries", "stream=nb_read_packets", "-of", "csv=p=0", path]).toString().trim());
const packets = (path: string) => run("ffprobe", ["-v", "error", "-select_streams", "v", "-show_entries", "packet=pts_time,dts_time", "-of", "csv=p=0", path]).toString();

/** y4m header and frame count of a stdout buffer. */
function y4m(buf: Buffer) {
  const nl = buf.indexOf(10);
  const header = buf.subarray(0, nl).toString();
  const w = Number(/ W(\d+)/.exec(header)![1]);
  const h = Number(/ H(\d+)/.exec(header)![1]);
  const c = / C(\S+)/.exec(header)![1];
  const frame = 6 + w * h * 2 * (c === "444p10" ? 3 : 1.5);
  return { w, h, c, frames: (buf.length - nl - 1) / frame };
}

describe.skipIf(!ENABLED)("HDR10+ job commands with real ffmpeg", () => {
  let dir = "";
  let src = "";

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "ffmpegnodes-hdr-"));
    src = join(dir, "src.mkv");
    // chapters: the mp4 muxer would turn them into a second track of the extracted MP4
    const chapters = join(dir, "chapters.txt");
    writeFileSync(chapters, ";FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=1500\ntitle=One\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=1500\nEND=3000\ntitle=Two\n");
    // 3 s PQ video with letterbox bars (1280×720, picture 1280×536), plus audio and chapters
    run("ffmpeg", [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "testsrc2=s=1280x536:r=24:d=3",
      "-f", "lavfi", "-i", "sine=d=3",
      "-i", chapters, "-map_chapters", "2", "-map", "0:v", "-map", "1:a",
      "-vf", "pad=1280:720:0:92,setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc,format=yuv420p10le",
      "-c:v", "libx265", "-x265-params", "log-level=error:bframes=3",
      "-c:a", "aac", src,
    ]);
  });
  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  function film(out: string): Graph {
    const nodes: GNode[] = [];
    const edges: GEdge[] = [];
    const add = (id: string, d: NodeData) => pushNode(nodes, edges, id, d);
    const link = (s: string, sh: string, t: string, th: string) => edges.push({ id: `${s}>${t}.${th}`, source: s, sourceHandle: sh, target: t, targetHandle: th });
    add("in", { ...newInputData(src), probe: probe(src) });
    add("enc", { ...encoder("video", "libx265"), params: { ...encoder("video", "libx265").params, preset: "ultrafast", params: "log-level=error:bframes=3" } });
    add("hdr", { ...newHdr10PlusData(), analysisWidth: 640 });
    const mux = newMuxerData(out);
    mux.slots = [
      { id: "s0", language: "", title: "", disposition: "", tag: "" },
      { id: "s1", language: "ger", title: "Stereo", disposition: "", tag: "" },
      { id: "s2", language: "", title: "", disposition: "", tag: "" },
    ];
    mux.nextSlot = 3;
    add("mux", mux);
    link("in", "f0", "enc", "in");
    link("enc", "out", "hdr", "in");
    link("in", "f0", "hdr", "frames");
    link("hdr", "out", "mux", "s0");
    link("in", "p1", "mux", "s1");
    return { nodes, edges };
  }

  for (const ext of ["mkv", "mp4"]) {
    it(`encodes to a temp ${ext}, measures the same frames and remuxes with timestamps kept`, () => {
      const out = join(dir, `out.${ext}`);
      const g = film(out);
      const ser = serialize(g);
      expect(validate(g, ser, negotiate(g)).filter((d) => d.severity === "error")).toEqual([]);
      run("ffmpeg", ["-v", "error", "-y", ...ser.args]);
      const temp = ser.outputs[0].tempPath!;
      expect(existsSync(temp)).toBe(true);
      expect(existsSync(out)).toBe(false);

      // the bar samples: full-size 4:2:0 frames, one each
      const cc = cropCommands(g, "hdr");
      expect(cc.error).toBeUndefined();
      const sample = y4m(run("ffmpeg", cc.commands[1]));
      expect(sample).toEqual({ w: 1280, h: 720, c: "420p10", frames: 1 });

      // the analysis sees as many frames as were encoded
      const a = analysisCommand(g, "hdr", { w: 1280, h: 536, x: 0, y: 92 });
      const frames = y4m(run("ffmpeg", a.args));
      expect(frames).toEqual({ w: 640, h: 268, c: "444p10", frames: 72 });

      const plan = hdr10plusPlan(g, ser);
      const s = plan.outputs[0].streams[0];
      run("ffmpeg", s.extractArgs);
      // Rust's inject needs a single-track MP4
      expect(probe(s.extracted).streams.map((x) => x.codec_type)).toEqual(["video"]);
      copyFileSync(s.extracted, s.injected); // Rust would add the metadata here
      run("ffmpeg", plan.outputs[0].remuxArgs);

      const p = probe(out);
      // the same streams as the encode wrote (in MP4 the chapters also show up as a text "data" track)
      expect(p.streams.map((x) => x.codec_type)).toEqual(probe(temp).streams.map((x) => x.codec_type));
      expect(p.streams.slice(0, 2).map((x) => x.codec_type)).toEqual(["video", "audio"]);
      expect(p.streams[1].tags?.language).toBe("ger");
      expect((p.streams[0] as { color_transfer?: string }).color_transfer).toBe("smpte2084");
      expect(packets(out)).toBe(packets(temp));
      const chapters = run("ffprobe", ["-v", "error", "-show_chapters", "-of", "csv=p=0", out]).toString().trim().split(/\r?\n/);
      expect(chapters).toHaveLength(2);
    });
  }

  it("encodes and measures in one ffmpeg: the y4m on stdout, progress on stderr", () => {
    const out = join(dir, "merged.mkv");
    const g = film(out);
    const ser = serialize(g);
    const c = encodeMeasureCommand(g, "hdr", { w: 1280, h: 536, x: 0, y: 92 });
    expect(c.error).toBeUndefined();
    const r = spawnSync("ffmpeg", ["-hide_banner", "-y", "-nostats", "-progress", "pipe:2", ...c.args], { maxBuffer: 1 << 30 });
    expect(r.status).toBe(0);
    // the same frames as the separate analysis
    expect(y4m(r.stdout)).toEqual({ w: 640, h: 268, c: "444p10", frames: 72 });
    expect(r.stderr.toString()).toMatch(/^progress=end\r?$/m);
    // the job's own Output is written as without the analysis
    const temp = ser.outputs[0].tempPath!;
    expect(probe(temp).streams.map((x) => x.codec_type)).toEqual(["video", "audio"]);
    expect(countPackets(temp)).toBe(72);
  });
});

// A trimmed Input (-ss/-t) on a 23.976 fps mkv (1 ms timestamps) with 2 s GOPs, like a film.
describe.skipIf(!ENABLED)("HDR10+ on a trimmed Input with real ffmpeg", () => {
  let dir = "";
  let src = "";

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "ffmpegnodes-hdr-trim-"));
    src = join(dir, "src.mkv");
    run("ffmpeg", [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "testsrc2=s=320x180:r=24000/1001:d=8",
      "-vf", "setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc,format=yuv420p10le",
      "-c:v", "libx265", "-x265-params", "log-level=error:keyint=48:min-keyint=48:scenecut=0:bframes=3", src,
    ]);
  });
  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  function trimmed(out: string, copy: boolean): Graph {
    const nodes: GNode[] = [];
    const edges: GEdge[] = [];
    const add = (id: string, d: NodeData) => pushNode(nodes, edges, id, d);
    const link = (s: string, sh: string, t: string, th: string) => edges.push({ id: `${s}>${t}.${th}`, source: s, sourceHandle: sh, target: t, targetHandle: th });
    add("in", { ...newInputData(src), probe: probe(src), options: { ...newInputData("").options, ss: "2.7", t: "3" } });
    if (!copy) add("enc", { ...encoder("video", "libx265"), params: { ...encoder("video", "libx265").params, preset: "ultrafast", params: "log-level=error" } });
    add("hdr", { ...newHdr10PlusData(), crop: "none" });
    add("mux", newMuxerData(out));
    if (!copy) link("in", "f0", "enc", "in");
    link(copy ? "in" : "enc", copy ? "p0" : "out", "hdr", "in");
    link("in", "f0", "hdr", "frames");
    link("hdr", "out", "mux", "s0");
    return { nodes, edges };
  }

  it("measures exactly the encoded frames", () => {
    const g = trimmed(join(dir, "enc.mkv"), false);
    const ser = serialize(g);
    run("ffmpeg", ["-v", "error", "-y", ...ser.args]);
    const frames = y4m(run("ffmpeg", analysisCommand(g, "hdr").args)).frames;
    expect(frames).toBe(countPackets(ser.outputs[0].tempPath!));
  });

  it("measures a stream copy from the copied stream, which starts at the keyframe before -ss", () => {
    const g = trimmed(join(dir, "copy.mkv"), true);
    const ser = serialize(g);
    expect(validate(g, ser, negotiate(g)).filter((d) => d.severity === "error")).toEqual([]);
    run("ffmpeg", ["-v", "error", "-y", ...ser.args]);
    const plan = hdr10plusPlan(g, ser);
    const a = plan.analyses[0];
    expect(a.fromCopy).toBeDefined();
    run("ffmpeg", a.fromCopy!.extractArgs);
    const copied = countPackets(a.fromCopy!.extracted);
    // more than the 3 s of the trimmed Input: the copy starts at the keyframe at 2 s
    expect(copied).toBeGreaterThan(Math.round(3 * 24000 / 1001));
    const c = copyAnalysisCommand(g, "hdr", a.fromCopy!.extracted);
    expect(c.error).toBeUndefined();
    // x265 makes open GOPs: the copy starts with a few leading frames that can't be decoded;
    // the inject gives them the first frame's metadata (Rust: `FFMPEG_E2E=1 cargo test e2e`)
    const measured = y4m(run("ffmpeg", c.args)).frames;
    expect(measured).toBeGreaterThan(Math.round(3 * 24000 / 1001));
    expect(copied - measured).toBeGreaterThanOrEqual(0);
    expect(copied - measured).toBeLessThanOrEqual(plan.outputs[0].streams[0].maxLeadIn);
  });
});
