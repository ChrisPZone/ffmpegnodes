import { describe, expect, it } from "vitest";
import { convertToGpu, encodesAv1, type GpuEnv } from "./convert";
import { gpuQuality, mapEncoder } from "./encoders";
import { encoder, paramsIdOf, pushNode } from "../test/fixtures";
import { newFilterData, newInputData, newMuxerData } from "../nodes/defs";
import { serialize } from "../serializer";
import { validate } from "../validation/diagnostics";
import { negotiate } from "../validation/negotiate";
import type { FilterNodeData, GEdge, GNode, Graph, InputNodeData, NodeData, ProbeResult } from "../model/types";

const probe = (codec = "h264", pix_fmt = "yuv420p", width = 1920, height = 1080): ProbeResult => ({
  streams: [{ index: 0, codec_type: "video", codec_name: codec, width, height, pix_fmt, avg_frame_rate: "25/1", r_frame_rate: "25/1" }],
  format: { duration: "10" },
});
const input = (p = probe()): InputNodeData => ({ ...newInputData("in.mkv"), probe: p });
const filter = (id: string, params = {}): FilterNodeData => ({ ...newFilterData(id), params: { ...newFilterData(id).params, ...params } });
const enc = (codec: string, params = {}, extra: { key: string; value: string }[] = []) => {
  const e = encoder("video", codec);
  return { ...e, params: { ...e.params, ...params }, extra };
};

/** Input → filters → encoder → Output; the filters are f0, f1 … */
function chain(inp: InputNodeData, filters: FilterNodeData[], e: NodeData): Graph {
  const nodes: GNode[] = [];
  const edges: GEdge[] = [];
  pushNode(nodes, edges, "in", inp);
  let from = ["in", "f0"];
  const link = (to: string, pad: string) => edges.push({ id: `${from[0]}>${to}`, source: from[0], sourceHandle: from[1], target: to, targetHandle: pad });
  filters.forEach((f, i) => {
    pushNode(nodes, edges, `f${i}`, f);
    link(`f${i}`, "in");
    from = [`f${i}`, "out"];
  });
  pushNode(nodes, edges, "enc", e);
  link("enc", "in");
  from = ["enc", "out"];
  const mux = newMuxerData("o.mkv");
  pushNode(nodes, edges, "mux", mux);
  link("mux", mux.slots[0].id);
  return { nodes, edges };
}

const GPUS: GpuEnv = {
  gpus: [{ index: 0, name: "NVIDIA GeForce RTX 4070 Ti" }, { index: 1, name: "NVIDIA GeForce RTX 3060 Ti" }],
  vulkanGpus: [{ index: 0, name: "NVIDIA GeForce RTX 3060 Ti" }, { index: 1, name: "NVIDIA GeForce RTX 4070 Ti" }],
  newId: (() => { let i = 0; return (k: string) => `${k}-new${i++}`; })(),
};
const run = (g: Graph, api: "cuda" | "vulkan", env = GPUS) => {
  const r = convertToGpu(g, api, env);
  const ser = serialize(r.graph);
  return { ...r, line: ser.args.join(" "), level: (id: string) => r.changes.find((c) => c.nodeId === id)?.level, why: (id: string) => r.changes.find((c) => c.nodeId === id) };
};

describe("switch to GPU", () => {
  it("moves decode, scale and encode to CUDA without a copy to system memory", () => {
    const r = run(chain(input(), [filter("scale", { w: "1280", h: "720" })], enc("libx264", { crf: 20 })), "cuda");
    expect(r.line).toContain("-hwaccel cuda -hwaccel_output_format cuda -i in.mkv");
    expect(r.line).toContain("scale_cuda=1280:720");
    expect(r.line).not.toMatch(/hwdownload|hwupload/);
    expect(r.line).toContain("-c:v:0 h264_nvenc");
    expect(r.line).toContain("-cq:v:0 20");
    expect([r.level("in"), r.level("f0"), r.level(paramsIdOf("enc"))]).toEqual(["same", "approx", "approx"]);
  });

  it("says which node a row is about: settings, codec and Output", () => {
    const r = run(chain(input(), [filter("scale", { w: "1280", h: "720" })], enc("libvpx-vp9")), "cuda");
    expect(r.why("in")?.detail).toBe("in.mkv");
    expect(r.why("f0")?.detail).toMatch(/Width 1280, Height 720$/);
    expect(r.why(paramsIdOf("enc"))).toMatchObject({ level: "stay", text: "There is no CUDA encoder for this format" });
    expect(r.why(paramsIdOf("enc"))?.detail).toMatch(/^VP9 \(libvpx, WebM\) · .+ · for o\.mkv$/);
  });

  it("does the same on Vulkan with libplacebo", () => {
    const r = run(chain(input(), [filter("scale", { w: "1280", h: "720" })], enc("libx265", { crf: 22 })), "vulkan");
    expect(r.line).toContain("-hwaccel vulkan -hwaccel_output_format vulkan -i in.mkv");
    expect(r.line).toContain("libplacebo=w=1280:h=720");
    expect(r.line).not.toMatch(/hwdownload|hwupload/);
    expect(r.line).toContain("-c:v:0 hevc_vulkan");
    expect(r.line).toContain("-qp:v:0 24");
  });

  it("keeps fps, trim, speed and setsar on the GPU", () => {
    const r = run(chain(input(), [filter("fps"), filter("crop", { w: "1920", h: "800" }), filter("setsar")], enc("libx264")), "cuda");
    expect(r.line).toMatch(/fps=[^,]+,crop=1920:800:trunc\(\(iw-ow\)\/4\)\*2:trunc\(\(ih-oh\)\/4\)\*2,scale_cuda=1920:800/);
    expect(r.line).toContain("-hwaccel_output_format cuda");
    expect(r.line).not.toMatch(/hwdownload|hwupload/);
  });

  it("runs Remove letterbox on the GPU, still the same node", () => {
    const g = chain(input(), [filter("letterbox", { top: 139, bottom: 140 })], enc("libx264"));
    const c = run(g, "cuda");
    const node = c.graph.nodes.find((n) => n.id === "f0")!.data as FilterNodeData;
    expect([node.defId, node.params.runOn]).toEqual(["letterbox", "cuda"]);
    expect(c.line).toContain("crop=iw:ih-280:0:138,scale_cuda=iw:ih-280");
    expect(run(g, "vulkan").line).toContain("libplacebo=w=iw:h=ih-280:crop_w=iw:crop_h=ih-280:crop_x=0:crop_y=138:apply_dolbyvision=0,setsar=1");
  });

  it("downloads once for a filter without a GPU version and says why it stays", () => {
    const r = run(chain(input(), [filter("scale", { w: "1280", h: "720" }), filter("hqdn3d")], enc("libx264")), "cuda");
    expect(r.why("f1")).toMatchObject({ level: "stay", text: "ffmpeg has no CUDA version of it" });
    expect(r.line).toMatch(/scale_cuda=1280:720[^,]*,hwdownload,format=nv12,hqdn3d/);
  });

  it("leaves a filter between CPU neighbours on the CPU", () => {
    const r = run(chain(input(), [filter("hqdn3d"), filter("scale"), filter("hqdn3d")], enc("libx264")), "cuda");
    expect(r.why("f1")?.text).toMatch(/neighbours run on the CPU/);
    expect(r.line).not.toContain("hwupload");
  });

  it("leaves formats the GPU can't take alone", () => {
    const prores = run(chain(input(probe("prores", "yuv422p10le")), [filter("scale")], enc("libx264", { pix_fmt: "yuv420p" })), "cuda");
    expect(prores.why("in")?.text).toBe("CUDA can't decode prores");
    expect(prores.why("f0")?.text).toMatch(/yuv422p10le/);
    expect(prores.line).toContain("-c:v:0 h264_nvenc");
    expect(prores.line).toContain("-pix_fmt:v:0 yuv420p");
    const hi10 = run(chain(input(probe("h264", "yuv420p10le")), [], enc("libx264")), "cuda");
    expect(hi10.changed).toBe(0);
    expect(run(chain(input(), [], enc("libx264", { crf: 0 })), "cuda").why(paramsIdOf("enc"))?.text).toMatch(/lossless/);
    expect(run(chain(input(), [], enc("prores_ks")), "vulkan").level(paramsIdOf("enc"))).toBe("stay");
  });

  it("keeps 10-bit output from an 8-bit source", () => {
    const g = chain(input(), [], enc("libx265", { pix_fmt: "yuv420p10le" }));
    const c = run(g, "cuda");
    expect(c.line).toMatch(/-highbitdepth:v:0 (1|true)/);
    expect(c.line).toContain("-hwaccel_output_format cuda");
    const v = run(g, "vulkan");
    expect(v.line).toContain("libplacebo=w=iw:h=ih:format=p010le");
    expect(v.changes.find((x) => x.text.includes("10-bit"))?.level).toBe("same");
  });

  it("converts 10-bit to 8-bit in the scaler in front of the encoder, or in an added one", () => {
    const ten = input(probe("hevc", "yuv420p10le"));
    const scaled = run(chain(ten, [filter("scale", { w: "1280", h: "720" })], enc("libx264", { pix_fmt: "yuv420p" })), "cuda");
    expect(scaled.line).toContain("scale_cuda=1280:720:format=nv12");
    expect(scaled.graph.nodes).toHaveLength(5);
    const direct = chain(ten, [], enc("libx264", { pix_fmt: "yuv420p" }));
    const r = run(direct, "cuda");
    expect(r.graph.nodes).toHaveLength(direct.nodes.length + 1);
    expect(r.line).toContain("scale_cuda=iw:ih:format=nv12");
  });

  it("keeps a forced 4:2:0 for frames that come from the CPU", () => {
    const prores = input(probe("prores", "yuv422p10le"));
    expect(run(chain(prores, [], enc("libx265", { pix_fmt: "yuv420p10le" })), "cuda").line).toContain("-pix_fmt:v:0 p010le");
    expect(run(chain(prores, [], enc("libx265", { pix_fmt: "yuv420p10le" })), "vulkan").line).toContain("format=p010le,hwupload");
    const png = input(probe("png", "rgb24"));
    expect(run(chain(png, [], enc("libx264", { pix_fmt: "yuv420p" })), "cuda").line).toContain("-pix_fmt:v:0 yuv420p");
    expect(run(chain(png, [], enc("libx264", { pix_fmt: "yuv420p" })), "vulkan").line).toContain("format=nv12,hwupload");
    expect(run(chain(input(), [filter("lut3d", { file: "a.cube" })], enc("libx264", { pix_fmt: "yuv420p" })), "cuda").line).toContain("-pix_fmt:v:0 yuv420p");
  });

  it("moves an Input that already decodes on the wrong GPU, and leaves its other settings", () => {
    const on1 = input();
    on1.options = { ...on1.options, hwaccel: "cuda", hwaccel_device: "1", gpuFrames: "off" };
    const r = run(chain(on1, [], enc("libsvtav1")), "cuda");
    const o = (r.graph.nodes.find((n) => n.id === "in")!.data as InputNodeData).options;
    expect([o.hwaccel_device, o.gpuFrames]).toEqual(["", "off"]);
    expect(r.why("in")?.text).toBe("Moves to GPU 0, the one that can encode AV1");
    expect((run(chain(on1, [], enc("libx264")), "cuda").graph.nodes.find((n) => n.id === "in")!.data as InputNodeData).options).toEqual(on1.options);
  });

  it("names the upload format behind a CPU filter for CUDA too", () => {
    const g = chain(input(), [filter("hqdn3d"), filter("scale", { w: "1280", h: "720" })], enc("libx264"));
    expect(run(g, "cuda").line).toMatch(/hqdn3d=[^,]+,format=\w+,hwupload_cuda,scale_cuda/);
  });

  it("uses the GPU that can encode AV1, or stays on the CPU without one", () => {
    const g = chain(input(), [], enc("libsvtav1"));
    expect(run(g, "cuda").line).not.toContain("hwaccel_device");
    const v = run(g, "vulkan");
    expect(v.line).toContain("-hwaccel vulkan -hwaccel_device 1");
    const old = run(g, "cuda", { ...GPUS, gpus: [{ index: 0, name: "NVIDIA GeForce RTX 3060 Ti" }] });
    expect(old.why(paramsIdOf("enc"))?.text).toBe("None of your GPUs can encode AV1");
    for (const n of ["NVIDIA GeForce RTX 4060", "NVIDIA GeForce RTX 5090", "NVIDIA RTX 4000 Ada Generation"]) expect(encodesAv1(n, "cuda")).toBe(true);
    for (const n of ["NVIDIA GeForce RTX 3090", "NVIDIA GeForce GTX 1660", "NVIDIA RTX A4000", "Quadro RTX 5000"]) expect(encodesAv1(n, "cuda")).toBe(false);
  });

  it("checks what this ffmpeg has", () => {
    const caps = { version: "", encoders: [], muxers: [], filters: [] };
    const r = run(chain(input(), [filter("crop")], enc("libx264")), "vulkan", { ...GPUS, caps });
    expect(r.why("f0")?.text).toBe("This ffmpeg has no libplacebo");
    expect(r.why(paramsIdOf("enc"))?.text).toBe("This ffmpeg has no h264_vulkan");
  });

  it("does nothing on the second run and leaves no errors behind", () => {
    for (const api of ["cuda", "vulkan"] as const) {
      const once = run(chain(input(), [filter("scale"), filter("crop"), filter("transpose"), filter("pad")], enc("libx264")), api);
      expect(validate(once.graph, serialize(once.graph), negotiate(once.graph)).filter((d) => d.severity === "error")).toEqual([]);
      const twice = convertToGpu(once.graph, api, GPUS);
      expect(twice.changed).toBe(0);
      expect(twice.graph).toEqual(once.graph);
    }
  });

  it("does not change the graph it is given", () => {
    const g = chain(input(), [filter("scale")], enc("libx265", { pix_fmt: "yuv420p10le" }));
    const before = structuredClone(g);
    convertToGpu(g, "cuda", GPUS);
    convertToGpu(g, "vulkan", GPUS);
    expect(g).toEqual(before);
  });
});

describe("encoder settings", () => {
  const map = (codec: string, to: string, api: "cuda" | "vulkan", params: Record<string, string | number>, extra: { key: string; value: string }[] = []) => {
    const e = enc(codec, params, extra);
    const m = mapEncoder({ codec, params: e.params, extra }, to, api);
    if ("stay" in m) throw new Error(m.stay);
    return m;
  };
  it("carries bitrates and presets over", () => {
    const m = map("libx264", "h264_nvenc", "cuda", { rc: "cbr", b: "4M", bufsize: "8M", preset: "slow", tune: "film", profile: "high" });
    expect(m.settings.params).toMatchObject({ nv_rc: "cbr", b: "4M", bufsize: "8M", preset: "p6", profile: "high" });
    expect(m.notes.join()).toContain("tune film");
  });
  it("reads raw parameters: known ones move, HDR10 values and the rest are named", () => {
    const m = map("libx265", "hevc_nvenc", "cuda", { params: "keyint=48:bframes=8:colorprim=bt2020:master-display=G(1,2):aq-mode=3" });
    expect(m.settings.extra).toEqual([{ key: "g", value: "48" }, { key: "color_primaries", value: "bt2020" }]);
    expect(m.settings.params.bf).toBe("4");
    expect(m.notes.join()).toContain("aq-mode=3");
    expect(m.notes.join()).toContain("HDR10 mastering");
  });
  it("maps quality in order", () => {
    expect(gpuQuality("h264", 23, "cuda")).toBe(23);
    expect(gpuQuality("hevc", 28, "vulkan")).toBe(30);
    const av1 = [0, 20, 32, 45, 63].map((c) => gpuQuality("av1", c, "vulkan"));
    expect([...av1].sort((a, b) => a - b)).toEqual(av1);
    expect(av1[2]).toBe(90);
  });
});
