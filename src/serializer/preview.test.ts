import { describe, expect, it } from "vitest";
import type { GEdge, GNode, Graph, InputOptions, NodeData, ProbeResult } from "../model/types";
import { newFilterData, newInputData, newMuxerData, newPreviewData } from "../nodes/defs";
import { encoder, pushNode } from "../test/fixtures";
import { serialize } from "./index";
import { hasAlpha, previewCommand } from "./preview";

const PROBE: ProbeResult = {
  format: { duration: "600.0", format_name: "matroska,webm" },
  streams: [
    { index: 0, codec_type: "video", codec_name: "h264", width: 3840, height: 2160, pix_fmt: "yuv420p", avg_frame_rate: "24" },
    { index: 1, codec_type: "audio", codec_name: "aac", sample_rate: "48000", channels: 2 },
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
  input(path = "in.mkv", options: Partial<InputOptions> = {}, probe = PROBE) {
    return this.add({ ...newInputData(path), probe, options: { ...newInputData("").options, ...options } });
  }
  link(source: string, sourceHandle: string, target: string, targetHandle: string) {
    this.edges.push({ id: `e${this.edges.length}`, source, sourceHandle, target, targetHandle });
  }
  preview(source: string, pad: string, time = "") {
    const id = this.add({ ...newPreviewData(), time });
    this.link(source, pad, id, "in");
    return id;
  }
  get graph(): Graph {
    return { nodes: this.nodes, edges: this.edges };
  }
}

const scale = (w = "1280") => ({ ...newFilterData("scale"), params: { w, h: "-2", flags: "" } });

describe("previewCommand", () => {
  it("renders one PNG of the branch feeding the preview to stdout", () => {
    const g = new G();
    const inp = g.input();
    const sc = g.add(scale());
    g.link(inp, "f0", sc, "in");
    const p = g.preview(sc, "out");
    const { args, error } = previewCommand(g.graph, p);
    expect(error).toBeUndefined();
    expect(args).toEqual([
      "-v", "error", "-nostdin", "-hide_banner",
      "-i", "in.mkv",
      "-filter_complex", "[0:v]scale=1280:-2[v]",
      "-map", "[v]", "-c:v:0", "png", "-pix_fmt:v:0", "rgb24", "-compression_level:v:0", "1",
      "-f", "image2pipe", "-frames:v", "1", "pipe:1",
    ]);
  });

  it("maps an Input pad directly", () => {
    const g = new G();
    const inp = g.input();
    const { args } = previewCommand(g.graph, g.preview(inp, "f0"));
    expect(args.slice(4, 8)).toEqual(["-i", "in.mkv", "-map", "0:v"]);
    expect(args).not.toContain("-filter_complex");
  });

  it("leaves out sibling branches, other inputs and audio", () => {
    const g = new G();
    const a = g.input("a.mkv");
    const b = g.input("b.mkv");
    const sc = g.add(scale());
    const venc = g.add(encoder("video", "libx264"));
    const aenc = g.add(encoder("audio", "aac"));
    const mux = g.add(newMuxerData("out.mp4"));
    g.link(a, "f0", sc, "in");
    g.link(sc, "out", venc, "in");
    g.link(b, "f1", aenc, "in");
    g.link(venc, "out", mux, "s0");
    g.link(aenc, "out", mux, "s1");
    const { args } = previewCommand(g.graph, g.preview(a, "f0"));
    expect(args).not.toContain("b.mkv");
    expect(args).not.toContain("out.mp4");
    expect(args).not.toContain("-filter_complex");
  });

  it("adds the time to the Input's own -ss and takes it off -t", () => {
    const g = new G();
    const inp = g.input("in.mkv", { ss: "10", t: "120" });
    const p = g.preview(inp, "f0", "00:01:30");
    const { args } = previewCommand(g.graph, p);
    expect(args.slice(4, 10)).toEqual(["-ss", "100", "-t", "30", "-i", "in.mkv"]);
  });

  it("does not seek without a time", () => {
    const g = new G();
    const { args } = previewCommand(g.graph, g.preview(g.input(), "f0"));
    expect(args).not.toContain("-ss");
  });

  it("does not seek into a single still image", () => {
    const g = new G();
    const still: ProbeResult = { format: { format_name: "png_pipe" }, streams: [{ index: 0, codec_type: "video", codec_name: "png", width: 400, height: 200, pix_fmt: "rgba" }] };
    const inp = g.input("logo.png", {}, still);
    const { args } = previewCommand(g.graph, g.preview(inp, "f0", "55"));
    expect(args).not.toContain("-ss");
    expect(args).toContain("rgba");
  });

  it("reports a time past the trimmed end and a bad time", () => {
    const g = new G();
    const inp = g.input("in.mkv", { t: "20" });
    expect(previewCommand(g.graph, g.preview(inp, "f0", "30")).error).toMatch(/past the end/);
    expect(previewCommand(g.graph, g.preview(inp, "f0", "abc")).error).toMatch(/not a time/);
  });

  it("reports an unwired preview and an input without a file", () => {
    const g = new G();
    const lone = g.add(newPreviewData());
    expect(previewCommand(g.graph, lone).error).toBe("Connect a video frames pad.");
    const empty = g.add({ ...newInputData(""), probe: PROBE });
    expect(previewCommand(g.graph, g.preview(empty, "f0")).error).toBe("Input has no file.");
  });

  it("downloads GPU frames before the PNG encoder", () => {
    const g = new G();
    const inp = g.input("in.mkv", { hwaccel: "cuda" });
    const sc = g.add({ ...newFilterData("scale_cuda"), params: { w: "1920", h: "-2", format: "", interp_algo: "" } });
    g.link(inp, "f0", sc, "in");
    const { args } = previewCommand(g.graph, g.preview(sc, "out"));
    expect(args).toContain("-hwaccel_output_format");
    expect(args[args.indexOf("-filter_complex") + 1]).toMatch(/scale_cuda=1920:-2,hwdownload,format=nv12\[v\]$/);
  });

  it("downloads in the NVDEC format when the Input's frames can't stay on the GPU", () => {
    const fc = (gpuFrames: "auto" | "off", cpuBranch: boolean) => {
      const g = new G();
      const inp = g.input("in.mkv", { hwaccel: "cuda", gpuFrames });
      const sc = g.add({ ...newFilterData("scale_cuda"), params: { w: "640", h: "-2", format: "", interp_algo: "" } });
      g.link(inp, "f0", sc, "in");
      if (cpuBranch) g.link(inp, "f0", g.add(newFilterData("crop")), "in");
      const { args } = previewCommand(g.graph, g.preview(sc, "out"));
      expect(args).not.toContain("-hwaccel_output_format");
      return args[args.indexOf("-filter_complex") + 1];
    };
    // ffmpeg copies cuda-decoded frames to system memory as nv12, not as the file's yuv420p
    const want = "[0:v]hwupload_cuda,scale_cuda=640:-2,hwdownload,format=nv12[v]";
    expect(fc("off", false)).toBe(want);
    expect(fc("auto", true)).toBe(want);
  });

  it("works upstream of a disabled Output", () => {
    const g = new G();
    const inp = g.input();
    const sc = g.add(scale());
    const venc = g.add(encoder("video", "libx264"));
    const mux = g.add({ ...newMuxerData("out.mp4"), disabled: true });
    g.link(inp, "f0", sc, "in");
    g.link(sc, "out", venc, "in");
    g.link(venc, "out", mux, "s0");
    const { args, error } = previewCommand(g.graph, g.preview(sc, "out"));
    expect(error).toBeUndefined();
    expect(args).toContain("[0:v]scale=1280:-2[v]");
  });

  it("does not change the main command", () => {
    const g = new G();
    const inp = g.input();
    const sc = g.add(scale());
    const venc = g.add(encoder("video", "libx264"));
    const mux = g.add(newMuxerData("out.mp4"));
    g.link(inp, "f0", sc, "in");
    g.link(sc, "out", venc, "in");
    g.link(venc, "out", mux, "s0");
    const before = serialize(g.graph).args;
    g.preview(sc, "out");
    g.preview(inp, "f0");
    expect(serialize(g.graph).args).toEqual(before);
  });

  it("knows alpha formats", () => {
    expect(["yuva420p", "rgba", "gbrap10le", "ya8"].every(hasAlpha)).toBe(true);
    expect(["yuv420p", "rgb24", "gbrp", "nv12", undefined].some(hasAlpha)).toBe(false);
  });
});
