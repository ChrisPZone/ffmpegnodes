import { describe, expect, it } from "vitest";
import type { GEdge, GNode, Graph, Hdr10PlusNodeData, InputOptions, NodeData, ProbeResult } from "../model/types";
import { newFilterData, newHdr10PlusData, newInputData, newMuxerData } from "../nodes/defs";
import { encoder, pushNode } from "../test/fixtures";
import { insertHdr10Plus, canAddHdr10Plus } from "../store/addHdr10Plus";
import { duplicateNodes } from "../store/duplicate";
import { validate } from "../validation/diagnostics";
import { negotiate } from "../validation/negotiate";
import { analysisCommand, copyAnalysisCommand, cropCommands, encodeMeasureCommand, hdr10plusPlan, parseCrop } from "./hdr10plus";
import { hdr10plusTempPath, serialize } from "./index";

const PROBE: ProbeResult = {
  format: { duration: "600.0", format_name: "matroska,webm" },
  streams: [
    { index: 0, codec_type: "video", codec_name: "hevc", width: 3840, height: 2160, pix_fmt: "yuv420p10le", avg_frame_rate: "24000/1001", color_transfer: "smpte2084" } as ProbeResult["streams"][0],
    { index: 1, codec_type: "audio", codec_name: "eac3", sample_rate: "48000", channels: 6 },
    { index: 2, codec_type: "subtitle", codec_name: "subrip" },
  ],
};

class G {
  nodes: GNode[] = [];
  edges: GEdge[] = [];
  private n = 0;
  add(data: NodeData, id = `n${this.n++}`) {
    pushNode(this.nodes, this.edges, id, data);
    return id;
  }
  input(options: Partial<InputOptions> = {}, probe = PROBE) {
    return this.add({ ...newInputData("in.mkv"), probe, options: { ...newInputData("").options, ...options } });
  }
  link(source: string, sourceHandle: string, target: string, targetHandle: string) {
    this.edges.push({ id: `e${this.edges.length}`, source, sourceHandle, target, targetHandle });
  }
  get graph(): Graph {
    return { nodes: this.nodes, edges: this.edges };
  }
}

/** Input → [scale] → x265 → HDR10+ → Output (with audio and subtitles copied). */
function film(opts: { codec?: string; hwaccel?: string; path?: string; hdr?: Partial<Hdr10PlusNodeData>; scale?: boolean; copy?: boolean; input?: Partial<InputOptions> } = {}) {
  const g = new G();
  const inp = g.input({ ...(opts.hwaccel ? { hwaccel: opts.hwaccel } : {}), ...opts.input });
  let src = { id: inp, pad: "f0" };
  if (opts.scale) {
    const sc = g.add({ ...newFilterData("scale"), params: { w: "1920", h: "-2", flags: "" } });
    g.link(inp, "f0", sc, "in");
    src = { id: sc, pad: "out" };
  }
  const enc = g.add(encoder("video", opts.codec ?? "libx265"));
  g.link(src.id, src.pad, enc, "in");
  const hdr = g.add({ ...newHdr10PlusData(), ...opts.hdr }, "hdr");
  if (opts.copy) g.link(inp, "p0", hdr, "in");
  else g.link(enc, "out", hdr, "in");
  g.link(src.id, src.pad, hdr, "frames");
  const mux = newMuxerData(opts.path ?? "C:/v/out.mkv");
  mux.slots = [0, 1, 2, 3].map((i) => ({ id: `s${i}`, language: "", title: "", disposition: "", tag: "" }));
  mux.nextSlot = 4;
  mux.slots[0].tag = "hvc1";
  const m = g.add(mux, "mux");
  g.link(hdr, "out", m, "s0");
  g.link(inp, "p1", m, "s1");
  g.link(inp, "p2", m, "s2");
  return { g, inp, enc, hdr, m };
}

describe("serialize with an HDR10+ node", () => {
  it("passes the packets through and writes the Output to a temp file", () => {
    const { g, hdr } = film();
    const ser = serialize(g.graph);
    expect(ser.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const a = ser.args;
    expect(a.slice(0, 2)).toEqual(["-i", "in.mkv"]);
    expect(a).toContain("-c:v:0");
    expect(a[a.indexOf("-c:v:0") + 1]).toBe("libx265");
    expect(a[a.length - 1]).toBe("C:/v/out.hdr10plus-tmp.mkv");
    expect(ser.outputs[0]).toMatchObject({ path: "C:/v/out.mkv", tempPath: "C:/v/out.hdr10plus-tmp.mkv" });
    expect(ser.outputs[0].streams.map((s) => s.hdr10plus)).toEqual([hdr, undefined, undefined]);
  });

  it("keeps Outputs without HDR10+ streams as they are", () => {
    const { g } = film();
    const other = g.add(newMuxerData("C:/v/audio.mka"), "mux2");
    g.link(g.nodes.find((n) => n.data.kind === "input")!.id, "p1", other, "s0");
    const ser = serialize(g.graph);
    expect(ser.outputs[1].tempPath).toBeUndefined();
    expect(ser.args[ser.args.length - 1]).toBe("C:/v/audio.mka");
  });

  it("refuses two HDR10+ nodes in a row", () => {
    const { g, hdr, m } = film();
    const second = g.add(newHdr10PlusData(), "hdr2");
    g.edges = g.edges.filter((e) => !(e.source === hdr && e.target === m));
    g.link(hdr, "out", second, "in");
    g.link(second, "out", m, "s0");
    expect(serialize(g.graph).diagnostics.map((d) => d.message)).toContain("Only one HDR10+ node per stream.");
  });

  it("names temp files next to the output", () => {
    expect(hdr10plusTempPath("C:/v/movie.mkv")).toBe("C:/v/movie.hdr10plus-tmp.mkv");
    expect(hdr10plusTempPath("/x/a.b/movie")).toBe("/x/a.b/movie.hdr10plus-tmp");
  });
});

describe("analysisCommand", () => {
  it("pipes the analysed frames, scaled down, as 10-bit y4m", () => {
    const { g, hdr } = film();
    const c = analysisCommand(g.graph, hdr);
    expect(c.error).toBeUndefined();
    expect(c.args).toEqual([
      "-v", "error", "-nostdin", "-hide_banner",
      "-i", "in.mkv",
      "-filter_complex", "[0:v]scale=960:-2:flags=area[v]",
      "-map", "[v]", "-c:v:0", "wrapped_avframe", "-pix_fmt:v:0", "yuv444p10le",
      "-f", "yuv4mpegpipe", "-fps_mode", "vfr", "-strict", "-1", "pipe:1",
    ]);
    expect(c.durationSec).toBe(600);
    expect(c.fps).toBeCloseTo(23.976);
  });

  it("crops before scaling and never scales up", () => {
    const { g, hdr } = film({ hdr: { analysisWidth: 4096 } });
    const c = analysisCommand(g.graph, hdr, { w: 3840, h: 1600, x: 0, y: 280 });
    expect(c.args).toContain("[0:v]crop=3840:1600:0:280,scale=3840:-2:flags=area[v]");
  });

  it("downloads CUDA frames for the analysis", () => {
    const { g, hdr } = film({ codec: "hevc_nvenc", hwaccel: "cuda" });
    // the real command keeps the frames on the GPU …
    expect(serialize(g.graph).args).toContain("-hwaccel_output_format");
    // … the analysis reads them in system memory
    const c = analysisCommand(g.graph, hdr);
    expect(c.args.slice(4, 8)).toEqual(["-hwaccel", "cuda", "-i", "in.mkv"]);
    expect(c.args).not.toContain("-hwaccel_output_format");
  });

  it("measures after the graph's own filters", () => {
    const { g, hdr } = film({ scale: true });
    expect(analysisCommand(g.graph, hdr).args).toContain("[0:v]scale=1920:-2,scale=960:-2:flags=area[v]");
  });

  it("needs the frames pad", () => {
    const { g, hdr } = film();
    g.edges = g.edges.filter((e) => e.targetHandle !== "frames");
    expect(analysisCommand(g.graph, hdr).error).toMatch(/Connect the frames/);
  });
});

describe("encodeMeasureCommand", () => {
  const tail = (c: { args: string[] }) => c.args.slice(c.args.indexOf("C:/v/out.hdr10plus-tmp.mkv") + 1);
  const Y4M = ["-c:v:0", "wrapped_avframe", "-pix_fmt:v:0", "yuv444p10le", "-f", "yuv4mpegpipe", "-fps_mode", "vfr", "-strict", "-1", "pipe:1"];

  it("adds the y4m pipe as the last Output, after the job's own, which stay as they are", () => {
    const { g, hdr } = film();
    const c = encodeMeasureCommand(g.graph, hdr, { w: 3840, h: 1600, x: 0, y: 280 });
    expect(c.error).toBeUndefined();
    // one -i: the encoder maps the Input stream, the branch filters it, ffmpeg decodes it once
    expect(c.args.filter((x) => x === "-i")).toHaveLength(1);
    expect(c.args).toContain("[0:v]crop=3840:1600:0:280,scale=960:-2:flags=area[v]");
    const own = serialize(g.graph).args;
    const enc = own.indexOf("-c:v:0");
    expect(c.args.slice(c.args.indexOf("-c:v:0"), c.args.indexOf("C:/v/out.hdr10plus-tmp.mkv") + 1)).toEqual(own.slice(enc));
    expect(tail(c)).toEqual(["-map", "[v]", ...Y4M]);
    expect(c.durationSec).toBe(600);
    expect(c.fps).toBeCloseTo(23.976);
  });

  it("splits the frames after the graph's own filters", () => {
    const { g, hdr } = film({ scale: true });
    const c = encodeMeasureCommand(g.graph, hdr);
    expect(c.args[c.args.indexOf("-filter_complex") + 1]).toBe("[0:v]scale=1920:-2,split=2[v0][t0];[t0]scale=960:-2:flags=area[v1]");
    expect(c.args).toContain("[v0]");
    expect(tail(c)).toEqual(["-map", "[v1]", ...Y4M]);
  });

  it("keeps CUDA frames on the GPU for the encoder and downloads only the measured ones", () => {
    const { g, inp, enc, hdr } = film({ codec: "hevc_nvenc", hwaccel: "cuda" });
    const sc = g.add({ ...newFilterData("scale_cuda"), params: { ...newFilterData("scale_cuda").params, w: "1920", h: "-2" } });
    g.edges = g.edges.filter((e) => !(e.source === inp && e.sourceHandle === "f0"));
    g.link(inp, "f0", sc, "in");
    g.link(sc, "out", enc, "in");
    g.link(sc, "out", hdr, "frames");
    const a = encodeMeasureCommand(g.graph, hdr).args;
    expect(a.slice(0, 6)).toEqual(["-hwaccel", "cuda", "-hwaccel_output_format", "cuda", "-i", "in.mkv"]);
    expect(a[a.indexOf("-filter_complex") + 1]).toBe("[0:v]scale_cuda=1920:-2,split=2[v0][t0];[t0]hwdownload,format=p010le,scale=960:-2:flags=area[v1]");
  });

  it("is not used for a stream copy", () => {
    const { g, hdr } = film({ copy: true });
    expect(encodeMeasureCommand(g.graph, hdr).error).toMatch(/stream copy/);
  });
});

describe("stream copy", () => {
  const copied = () => film({ copy: true, hwaccel: "cuda", input: { ss: "30", t: "30" } });

  it("measures the copied stream after the encode, with the Input's decoder but no trim", () => {
    const { g, hdr } = copied();
    const ser = serialize(g.graph);
    const plan = hdr10plusPlan(g.graph, ser);
    const s = plan.outputs[0].streams[0];
    expect(plan.analyses[0].fromCopy).toEqual({ extracted: s.extracted, extractArgs: s.extractArgs });
    const c = copyAnalysisCommand(g.graph, hdr, s.extracted);
    expect(c.error).toBeUndefined();
    expect(c.args).toEqual([
      "-v", "error", "-nostdin", "-hide_banner",
      "-hwaccel", "cuda", "-i", s.extracted,
      "-filter_complex", "[0:v]scale=960:-2:flags=area[v]",
      "-map", "[v]", "-c:v:0", "wrapped_avframe", "-pix_fmt:v:0", "yuv444p10le",
      "-f", "yuv4mpegpipe", "-fps_mode", "passthrough", "-strict", "-1", "pipe:1",
    ]);
    expect(c.durationSec).toBe(30);
    // a few undecodable leading frames of the copy may borrow the first frame's metadata
    expect(s.maxLeadIn).toBeGreaterThan(0);
  });

  it("finds the bars on the copied Input stream", () => {
    const { g, hdr } = copied();
    const r = cropCommands(g.graph, hdr);
    expect(r.error).toBeUndefined();
    expect(r.commands[0]).toContain("-ss");
  });

  it("does not need the frames pad", () => {
    const { g, hdr } = copied();
    const frames = (gr: Graph) => validate(gr, serialize(gr), negotiate(gr)).filter((d) => d.nodeId === hdr);
    expect(frames(g.graph).map((d) => d.severity)).toEqual(["info"]);
    g.edges = g.edges.filter((e) => e.targetHandle !== "frames");
    expect(frames(g.graph)).toEqual([]);
  });

  it("measures encoded frames next to the encode", () => {
    const { g } = film();
    const plan = hdr10plusPlan(g.graph, serialize(g.graph));
    expect(plan.analyses[0].fromCopy).toBeUndefined();
    expect(plan.outputs[0].streams[0].maxLeadIn).toBe(0);
  });
});

describe("cropCommands", () => {
  it("grabs one frame per sample, spread over 10–90 % of the video", () => {
    const { g, hdr } = film({ hdr: { cropSamples: 4 } });
    const r = cropCommands(g.graph, hdr);
    expect(r.error).toBeUndefined();
    expect(r.commands).toHaveLength(4);
    const ss = r.commands.map((a) => a[a.indexOf("-ss") + 1]);
    expect(ss).toEqual(["120", "240", "360", "480"]);
    expect(r.commands[0]).toContain("yuv420p10le");
    expect(r.commands[0].slice(-9)).toEqual(["-f", "yuv4mpegpipe", "-frames:v", "1", "-fps_mode", "vfr", "-strict", "-1", "pipe:1"]);
    // no scaling: the bars are measured at full size
    expect(r.commands[0].join(" ")).not.toContain("scale");
  });

  it("needs a known length", () => {
    const { g, hdr } = film();
    const inp = g.nodes.find((n) => n.data.kind === "input")!;
    inp.data = { ...inp.data, probe: { ...PROBE, format: {} } } as NodeData;
    expect(cropCommands(g.graph, hdr).error).toMatch(/length/);
  });
});

describe("hdr10plusPlan", () => {
  it("extracts, injects and remuxes each HDR10+ stream", () => {
    const { g, hdr, m } = film({ path: "C:/v/out.mp4" });
    const ser = serialize(g.graph);
    const plan = hdr10plusPlan(g.graph, ser);
    expect(plan.analyses).toEqual([
      expect.objectContaining({ nodeId: hdr, analyse: true, jsonPath: "C:/v/out.hdr10plus-tmp.0.json", crop: "auto" }),
    ]);
    const o = plan.outputs[0];
    expect(o).toMatchObject({ muxerId: m, finalPath: "C:/v/out.mp4", tempPath: "C:/v/out.hdr10plus-tmp.mp4" });
    expect(o.streams[0].extractArgs).toEqual([
      "-v", "error", "-nostdin", "-hide_banner", "-y",
      "-i", "C:/v/out.hdr10plus-tmp.mp4", "-map", "0:0", "-map_chapters", "-1", "-c", "copy", "-f", "mp4", "C:/v/out.hdr10plus-tmp.v0.mp4",
    ]);
    expect(o.remuxArgs).toEqual([
      "-v", "error", "-nostdin", "-hide_banner", "-y",
      "-i", "C:/v/out.hdr10plus-tmp.mp4", "-i", "C:/v/out.hdr10plus-tmp.v0.hdr10plus.mp4",
      "-map", "1:0", "-map", "0:1", "-map", "0:2",
      "-map_metadata", "0", "-map_chapters", "0", "-c", "copy",
      "-map_metadata:s:0", "0:s:0", "-map_metadata:s:1", "0:s:1", "-map_metadata:s:2", "0:s:2",
      "-tag:0", "hvc1",
      "-movflags", "+faststart",
      "C:/v/out.mp4",
    ]);
    expect(plan.tempFiles.sort()).toEqual(
      ["C:/v/out.hdr10plus-tmp.0.json", "C:/v/out.hdr10plus-tmp.mp4", "C:/v/out.hdr10plus-tmp.v0.mp4", "C:/v/out.hdr10plus-tmp.v0.hdr10plus.mp4"].sort(),
    );
  });

  it("keeps the JSON next to the output, or uses the picked one", () => {
    const keep = film({ hdr: { saveJson: true } });
    const p1 = hdr10plusPlan(keep.g.graph, serialize(keep.g.graph));
    expect(p1.analyses[0].jsonPath).toBe("C:/v/out.hdr10plus.json");
    expect(p1.tempFiles).not.toContain("C:/v/out.hdr10plus.json");
    const given = film({ hdr: { source: "json", jsonPath: "D:/meta/resolve.json" } });
    const p2 = hdr10plusPlan(given.g.graph, serialize(given.g.graph));
    expect(p2.analyses[0]).toMatchObject({ analyse: false, jsonPath: "D:/meta/resolve.json" });
    expect(p2.tempFiles).not.toContain("D:/meta/resolve.json");
  });

  it("is empty without HDR10+ streams", () => {
    const g = new G();
    const inp = g.input();
    const m = g.add(newMuxerData("o.mkv"));
    g.link(inp, "p0", m, "s0");
    expect(hdr10plusPlan(g.graph, serialize(g.graph))).toEqual({ analyses: [], outputs: [], tempFiles: [] });
  });

  it("parses manual crops", () => {
    expect(parseCrop("3840:1600:0:280")).toEqual({ w: 3840, h: 1600, x: 0, y: 280 });
    expect(parseCrop("auto")).toBeUndefined();
    expect(parseCrop("0:10:0:0")).toBeUndefined();
  });
});

describe("Add HDR10+", () => {
  it("goes between the encoder and its Outputs, measuring the encoder's frames", () => {
    const g = new G();
    const inp = g.input();
    const enc = g.add(encoder("video", "hevc_nvenc"));
    g.link(inp, "f0", enc, "in");
    const m = g.add(newMuxerData("o.mkv"));
    g.link(enc, "out", m, "s0");
    expect(canAddHdr10Plus(g.nodes, g.edges, enc)).toBe(true);
    const r = insertHdr10Plus(g.nodes, g.edges, enc, () => "h1");
    expect(r.id).toBe("h1");
    const wires = r.edges.map((e) => `${e.source}.${e.sourceHandle}>${e.target}.${e.targetHandle}`);
    expect(wires).toContain(`${enc}.out>h1.in`);
    expect(wires).toContain(`h1.out>${m}.s0`);
    expect(wires).toContain(`${inp}.f0>h1.frames`);
    expect(wires).not.toContain(`${enc}.out>${m}.s0`);
    expect(canAddHdr10Plus(r.nodes, r.edges, enc)).toBe(false);
    expect(serialize({ nodes: r.nodes, edges: r.edges }).outputs[0].tempPath).toBe("o.hdr10plus-tmp.mkv");
  });

  it("is only offered on video encoders", () => {
    const g = new G();
    const a = g.add(encoder("audio", "aac"));
    expect(canAddHdr10Plus(g.nodes, g.edges, a)).toBe(false);
  });

  it("duplicates like other nodes", () => {
    const { g, hdr } = film();
    const r = duplicateNodes(g.nodes, g.edges, [hdr], { newId: () => "copy" });
    expect(r.nodes[0].data).toEqual(g.nodes.find((n) => n.id === hdr)!.data);
  });
});

describe("validate HDR10+", () => {
  const msgs = (g: Graph) => validate(g, serialize(g), negotiate(g)).filter((d) => d.nodeId === "hdr").map((d) => d.message);

  it("accepts the usual wiring", () => {
    expect(msgs(film().g.graph)).toEqual([]);
  });

  it("needs HEVC or AV1", () => {
    expect(msgs(film({ codec: "libx264" }).g.graph)).toContain("HDR10+ needs HEVC or AV1; this stream is h264.");
    expect(msgs(film({ codec: "libsvtav1" }).g.graph)).toEqual([]);
  });

  it("checks the wiring and the JSON file", () => {
    const { g } = film({ hdr: { source: "json" } });
    expect(msgs(g.graph)).toContain("Pick an HDR10+ JSON file.");
    const f = film();
    f.g.edges = f.g.edges.filter((e) => e.targetHandle !== "frames");
    expect(msgs(f.g.graph)).toContain("Connect the frames to analyse (normally the encoder's input).");
    const bad = film({ hdr: { crop: "wide" } });
    expect(msgs(bad.g.graph)[0]).toMatch(/not auto, none or W:H:X:Y/);
  });

  it("warns when the measured frames differ from the encoded ones", () => {
    const { g, inp, hdr } = film({ scale: true });
    g.edges = g.edges.filter((e) => e.targetHandle !== "frames");
    g.link(inp, "f0", hdr, "frames");
    expect(msgs(g.graph)[0]).toMatch(/not the ones the encoder gets/);
  });

  it("warns for SDR sources", () => {
    const sdr: ProbeResult = { ...PROBE, streams: [{ ...PROBE.streams[0], color_transfer: "bt709" } as ProbeResult["streams"][0], ...PROBE.streams.slice(1)] };
    const { g } = film();
    const inp = g.nodes.find((n) => n.data.kind === "input")!;
    inp.data = { ...inp.data, probe: sdr } as NodeData;
    expect(msgs(g.graph)[0]).toMatch(/not PQ/);
  });

  /** film() with its scale replaced by a generic `filter` with `params`, on an Input tagged `trc`. */
  function filtered(filter: string, params: Record<string, string>, trc: string) {
    const f = film({ scale: true });
    const inp = f.g.nodes.find((n) => n.data.kind === "input")!;
    inp.data = { ...inp.data, probe: { ...PROBE, streams: [{ ...PROBE.streams[0], color_transfer: trc } as ProbeResult["streams"][0], ...PROBE.streams.slice(1)] } } as NodeData;
    const sc = f.g.nodes.find((n) => n.data.kind === "filter")!;
    sc.data = { kind: "filter", defId: "generic", params, generic: { name: filter, io: "V->V", description: "" } };
    for (const e of f.g.edges) {
      if (e.target === sc.id) e.targetHandle = "in0";
      if (e.source === sc.id) e.sourceHandle = "out0";
    }
    return f.g.graph;
  }

  it("checks the transfer of the measured frames, not the Input's", () => {
    // linear EXR → zscale to PQ: fine
    const pq = { transferin: "linear", transfer: "smpte2084", primaries: "bt2020", matrix: "bt2020nc" };
    expect(msgs(filtered("zscale", pq, "linear"))).toEqual([]);
    expect(msgs(filtered("setparams", { color_trc: "smpte2084" }, "bt709"))).toEqual([]);
    // PQ source made SDR on the way
    expect(msgs(filtered("zscale", { transfer: "bt709" }, "smpte2084"))[0]).toMatch(/measured video is bt709, not PQ/);
    // a filter that keeps the transfer: the Input's counts
    expect(msgs(filtered("zscale", { filter: "lanczos" }, "linear"))[0]).toMatch(/is linear, not PQ/);
    // tonemap / LUTs: unknown, no warning
    expect(msgs(filtered("lut3d", { file: "x.cube" }, "linear"))).toEqual([]);
  });

  it("checks a stream copy's own transfer", () => {
    const { g } = film({ copy: true });
    expect(msgs(g.graph).filter((m) => /not PQ/.test(m))).toEqual([]);
    const inp = g.nodes.find((n) => n.data.kind === "input")!;
    inp.data = { ...inp.data, probe: { ...PROBE, streams: [{ ...PROBE.streams[0], color_transfer: "arib-std-b67" } as ProbeResult["streams"][0], ...PROBE.streams.slice(1)] } } as NodeData;
    expect(msgs(g.graph).some((m) => /arib-std-b67, not PQ/.test(m))).toBe(true);
  });
});
