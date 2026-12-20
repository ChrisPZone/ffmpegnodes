import { describe, expect, it } from "vitest";
import { newFilterData, newInputData, newMuxerData, normalizeMuxerSlots } from "../nodes/defs";
import { serialize } from "../serializer";
import { validate } from "../validation/diagnostics";
import { negotiate } from "../validation/negotiate";
import { encoder, paramsIdOf, pushNode } from "../test/fixtures";
import type { GEdge, GNode, Graph, InputNodeData, NodeData, ProbeResult } from "../model/types";
import { canMoveGpu, onGpu } from "./gpu";
import { prepareItem, type PrepareIpc } from "./prepare";

const v = (index: number, height = 1080) => ({ index, codec_type: "video" as const, codec_name: "h264", width: 1920, height, pix_fmt: "yuv420p", avg_frame_rate: "25/1" });
const a = (index: number) => ({ index, codec_type: "audio" as const, codec_name: "aac", sample_rate: "48000", channels: 2, channel_layout: "stereo" });
const probeOf = (streams: ProbeResult["streams"]): ProbeResult => ({ format: { duration: "10" }, streams });

class G {
  nodes: GNode[] = [];
  edges: GEdge[] = [];
  add(id: string, data: NodeData) {
    pushNode(this.nodes, this.edges, id, data);
  }
  link(source: string, sourceHandle: string, target: string, targetHandle = "in") {
    const t = this.nodes.find((n) => n.id === target)!;
    if (t.data.kind === "muxer") targetHandle = t.data.slots[t.data.slots.length - 1].id;
    this.edges.push({ id: `e${this.edges.length}`, source, sourceHandle, target, targetHandle });
    if (t.data.kind === "muxer") t.data = normalizeMuxerSlots(t.data, t.id, this.edges) ?? t.data;
  }
  get graph(): Graph {
    return { nodes: this.nodes, edges: this.edges };
  }
}

/** Input → Remove letterbox → x264 → automatic Output, audio copied. */
function recode(lb: Record<string, unknown> = {}) {
  const g = new G();
  g.add("in", { ...newInputData("C:/v/first.mkv"), probe: probeOf([v(0), a(1)]), probedPath: "C:/v/first.mkv", batch: { items: ["C:/v/*.mkv"] } });
  const base = newFilterData("letterbox");
  g.add("lb", { ...base, ...lb, params: { ...base.params, ...((lb.params as object) ?? {}) } } as NodeData);
  g.add("enc", encoder("video", "libx264"));
  g.add("out", newMuxerData());
  g.link("in", "f0", "lb");
  g.link("lb", "out", "enc");
  g.link("enc", "out", "out");
  g.link("in", "p1", "out");
  return g.graph;
}

function fakeIpc(probes: Record<string, ProbeResult>, calls: string[] = []): PrepareIpc {
  return {
    probe: async (path, args) => {
      calls.push(`probe ${path} ${args.join(" ")}`.trim());
      const p = probes[path];
      if (!p) throw new Error(`${path}: No such file`);
      return p;
    },
    listDir: async () => ["shot_0101.exr", "shot_0102.exr", "shot_0103.exr"],
    exrChannels: async () => ({ parts: [{ name: null, channels: ["Output.B", "Output.G", "Output.R"] }] }),
    detectLetterbox: async (req) => {
      calls.push(`letterbox ${req.path}`);
      return { top: 40, bottom: 40, left: 0, right: 0, width: req.width, height: req.height, usable: 9, sampled: 9, warning: null };
    },
  };
}

describe("prepareItem", () => {
  it("probes the file, detects its bars and names the Output after it", async () => {
    const calls: string[] = [];
    const r = await prepareItem(recode({ letterbox: { path: "C:/v/first.mkv", height: 1080 }, params: { top: 100, bottom: 100 } }), "in", "C:/v/second.mkv", fakeIpc({ "C:/v/second.mkv": probeOf([v(0), a(1)]) }, calls));
    expect(r.error).toBeUndefined();
    expect(calls).toEqual(["probe C:/v/second.mkv", "letterbox C:/v/second.mkv"]);
    expect(r.ser.args).toContain("C:/v/second.mkv");
    expect(r.ser.outputs[0].path).toBe("C:/v/second recode.mkv");
    expect(r.ser.args.join(" ")).toContain("crop=iw:ih-80:0:40");
    const lb = r.graph.nodes.find((n) => n.id === "lb")!.data;
    expect(lb).toMatchObject({ letterbox: { path: "C:/v/second.mkv" } });
  });

  it("keeps bars that were typed in, not detected", async () => {
    const calls: string[] = [];
    const r = await prepareItem(recode({ params: { top: 20, bottom: 20 } }), "in", "C:/v/second.mkv", fakeIpc({ "C:/v/second.mkv": probeOf([v(0), a(1)]) }, calls));
    expect(calls).toEqual(["probe C:/v/second.mkv"]);
    expect(r.ser.args.join(" ")).toContain("crop=iw:ih-40:0:20");
  });

  it("does not drop a wire to a stream the file lacks: the item gets an error", async () => {
    const r = await prepareItem(recode(), "in", "C:/v/silent.mkv", fakeIpc({ "C:/v/silent.mkv": probeOf([v(0)]) }));
    expect(r.error).toMatch(/no stream #1/);
    expect(r.graph.edges.some((e) => e.sourceHandle === "p1")).toBe(true);
  });

  it("fails when the file can't be probed", async () => {
    const r = await prepareItem(recode(), "in", "C:/v/gone.mkv", fakeIpc({}));
    expect(r.error).toMatch(/No such file/);
  });

  it("fills the sequence start and an EXR layer ffmpeg can read", async () => {
    const g = new G();
    g.add("in", { ...newInputData("C:/s/a_%04d.exr"), batch: { items: ["C:/s/shot_%04d.exr"] } });
    g.add("enc", encoder("video", "libx264"));
    g.add("out", newMuxerData());
    g.link("in", "f0", "enc");
    g.link("enc", "out", "out");
    const calls: string[] = [];
    const r = await prepareItem(g.graph, "in", "C:/s/shot_%04d.exr", fakeIpc({ "C:/s/shot_%04d.exr": probeOf([v(0)]) }, calls));
    const d = r.graph.nodes.find((n) => n.id === "in")!.data as InputNodeData;
    expect(d.options.start_number).toBe("101");
    expect(d.options.exr_layer).toBe("Output");
    expect(d.sequence).toMatchObject({ first: 101, last: 103 });
    expect(calls[0]).toBe("probe C:/s/shot_%04d.exr -start_number 101 -layer Output");
  });
});

describe("GPU lanes", () => {
  function nvencGraph(cuda: boolean) {
    const g = new G();
    g.add("in", { ...newInputData("C:/v/a.mkv"), probe: probeOf([v(0)]), options: { ...newInputData("").options, hwaccel: cuda ? "cuda" : "" } });
    g.add("sc", { ...newFilterData("scale_cuda") });
    g.add("enc", encoder("video", "hevc_nvenc"));
    g.add("out", newMuxerData("C:/v/out.mkv"));
    g.link("in", "f0", "sc");
    g.link("sc", "out", "enc");
    g.link("enc", "out", "out");
    return g.graph;
  }

  it("moves a CUDA decode + nvenc graph to another GPU", () => {
    const g = nvencGraph(true);
    expect(canMoveGpu(g, serialize(g))).toBe(true);
    const args = onGpu(g, 1).ser.args.join(" ");
    expect(args).toContain("-hwaccel cuda -hwaccel_device 1");
  });

  it("moves the upload and -gpu of a CPU-decoded graph", () => {
    const g = nvencGraph(false);
    const r = onGpu(g, 1);
    const args = r.ser.args.join(" ");
    expect(args).toContain("hwupload_cuda=device=1");
    expect(r.graph.nodes.find((n) => n.id === paramsIdOf("enc"))!.data).toMatchObject({ params: { gpu: "1" } });
  });

  it("leaves CPU graphs and graphs on several GPUs alone", () => {
    const cpu = recode();
    expect(canMoveGpu(cpu, serialize(cpu))).toBe(false);
    const two = nvencGraph(true);
    const p = two.nodes.find((n) => n.id === paramsIdOf("enc"))!;
    p.data = { ...p.data, params: { ...(p.data as { params: object }).params, gpu: "1" } } as NodeData;
    // frames stay on GPU 0, so nvenc runs there and -gpu is ignored: still one GPU
    expect(canMoveGpu(two, serialize(two))).toBe(true);
  });
});

describe("batch checks", () => {
  const check = (g: Graph) => validate(g, serialize(g), negotiate(g)).filter((d) => d.message.startsWith("Batch") || d.message.includes("batch list"));

  it("wants automatic Output names and warns about direct stream wires", () => {
    const g = recode();
    expect(check(g).map((d) => d.severity)).toEqual(["warning"]);
    const out = g.nodes.find((n) => n.id === "out")!;
    out.data = { ...out.data, autoName: undefined, path: "C:/v/out.mkv" } as NodeData;
    const ds = check(g);
    expect(ds.find((d) => d.severity === "error")).toMatchObject({ nodeId: "out", fix: { label: "Name automatically" } });
  });

  it("allows one batch Input", () => {
    const g = recode();
    g.nodes.push({ id: "in2", position: { x: 0, y: 0 }, data: { ...newInputData("C:/v/logo.png"), batch: { items: ["C:/v/*.png"] } } });
    expect(check(g).find((d) => d.nodeId === "in2")?.message).toBe("Only one Input can have a batch list.");
  });
});
