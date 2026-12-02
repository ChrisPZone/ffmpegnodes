import { describe, expect, it } from "vitest";
import { DEFAULT_AUTO_NAME, newInputData, newMuxerData, newSelectorData, normalizeMuxerSlots } from "../nodes/defs";
import { serialize } from "../serializer";
import { duplicateNodes } from "../store/duplicate";
import { validate } from "../validation/diagnostics";
import { negotiate } from "../validation/negotiate";
import { encoder, pushNode } from "../test/fixtures";
import { autoOutputPath, outputPath, resolveOutputPaths } from "./outputName";
import { SELECTOR_FRAMES, SELECTOR_IN, STREAMS_PAD } from "./selectors";
import type { AutoName, GEdge, GNode, Graph, MuxerNodeData, NodeData, ProbeResult } from "./types";

const PROBE: ProbeResult = {
  format: { duration: "10" },
  streams: [
    { index: 0, codec_type: "video", codec_name: "h264", width: 1920, height: 1080, pix_fmt: "yuv420p", avg_frame_rate: "25/1" },
    { index: 1, codec_type: "audio", codec_name: "aac", sample_rate: "48000", channels: 2, channel_layout: "stereo" },
  ],
};

class G {
  nodes: GNode[] = [];
  edges: GEdge[] = [];
  add(id: string, data: NodeData) {
    pushNode(this.nodes, this.edges, id, data);
    return id;
  }
  link(source: string, sourceHandle: string, target: string, targetHandle = "in") {
    const t = this.nodes.find((n) => n.id === target)!;
    if (t.data.kind === "muxer") targetHandle = t.data.slots[t.data.slots.length - 1].id;
    this.edges.push({ id: `e${this.edges.length}`, source, sourceHandle, target, targetHandle });
    if (t.data.kind === "muxer") t.data = normalizeMuxerSlots(t.data, t.id, this.edges) ?? t.data;
  }
  out(id = "out") {
    return this.nodes.find((n) => n.id === id) as GNode<MuxerNodeData>;
  }
  get graph(): Graph {
    return { nodes: this.nodes, edges: this.edges };
  }
}

const auto = (a: Partial<AutoName> = {}): MuxerNodeData => ({ ...newMuxerData(), autoName: { ...DEFAULT_AUTO_NAME, ...a } });

/** Input → x264 → Output, plus the audio copied. */
function videoGraph(inPath: string, a: Partial<AutoName> = {}) {
  const g = new G();
  g.add("in", { ...newInputData(inPath), probe: PROBE });
  g.add("v", encoder("video", "libx264"));
  g.add("out", auto(a));
  g.link("in", "f0", "v");
  g.link("v", "out", "out");
  g.link("in", "p1", "out");
  return g;
}

describe("automatic output names", () => {
  it("builds folder + prefix + name + suffix + extension", () => {
    const g = videoGraph("W:\\videos\\movie.mp4", { dir: "C:\\clips\\", prefix: "FHD ", suffix: " 5-1", ext: "mkv" });
    expect(autoOutputPath(g, g.out())).toBe("C:\\clips\\FHD movie 5-1.mkv");
  });

  it("defaults to the Input's folder, ' recode' and mkv with video", () => {
    const d = videoGraph("W:\\videos\\movie.mp4");
    expect(autoOutputPath(d, d.out())).toBe("W:\\videos\\movie recode.mkv");
    const g = videoGraph("/home/me/movie.mp4", { dir: "/tmp/out" });
    expect(autoOutputPath(g, g.out())).toBe("/tmp/out/movie recode.mkv");
    const w = videoGraph("W:\\movie.mp4", { dir: "C:\\clips" });
    expect(autoOutputPath(w, w.out())).toBe("C:\\clips\\movie recode.mkv");
  });

  it("keeps the Input's extension without video", () => {
    const g = new G();
    g.add("in", { ...newInputData("C:/music/song.flac"), probe: { ...PROBE, streams: [PROBE.streams[1]] } });
    g.add("a", encoder("audio", "flac"));
    g.add("out", auto());
    g.link("in", "f1", "a");
    g.link("a", "out", "out");
    expect(autoOutputPath(g, g.out())).toBe("C:/music/song recode.flac");
  });

  it("numbers image files unless one still is wanted", () => {
    const g = videoGraph("C:/v/movie.mp4", { ext: "png" });
    expect(autoOutputPath(g, g.out())).toBe("C:/v/movie recode_%05d.png");
    g.out().data = { ...g.out().data, singleImage: true };
    expect(autoOutputPath(g, g.out())).toBe("C:/v/movie recode.png");
  });

  it("drops the frame number of an image sequence Input", () => {
    const g = videoGraph("C:/shots/shot_%04d.exr");
    expect(autoOutputPath(g, g.out())).toBe("C:/shots/shot recode.mkv");
  });

  it("follows Stream Selectors", () => {
    const g = new G();
    g.add("in", { ...newInputData("C:/v/film.mkv"), probe: PROBE });
    g.add("sel", newSelectorData("video"));
    g.add("v", encoder("video", "libx264"));
    g.add("out", auto());
    g.link("in", STREAMS_PAD, "sel", SELECTOR_IN);
    g.link("sel", SELECTOR_FRAMES, "v");
    g.link("v", "out", "out");
    expect(autoOutputPath(g, g.out())).toBe("C:/v/film recode.mkv");
  });

  it("is empty without an Input, and manual Outputs keep their path", () => {
    const g = new G();
    g.add("out", auto());
    expect(outputPath(g, g.out())).toBe("");
    g.out().data = { ...newMuxerData("C:/x.mp4") };
    expect(outputPath(g, g.out())).toBe("C:/x.mp4");
    const graph = g.graph;
    expect(resolveOutputPaths(graph)).toBe(graph);
  });

  it("writes the automatic path into the command", () => {
    const g = videoGraph("C:/v/movie.mp4");
    const ser = serialize(g.graph);
    expect(ser.args[ser.args.length - 1]).toBe("C:/v/movie recode.mkv");
    expect(ser.outputs[0].path).toBe("C:/v/movie recode.mkv");
    expect(validate(g.graph, ser, negotiate(g.graph)).filter((d) => d.severity === "error")).toEqual([]);
  });

  it("flags two Outputs with the same automatic name", () => {
    const g = videoGraph("C:/v/movie.mp4");
    g.add("out2", auto());
    g.link("in", "p1", "out2");
    // audio only, but the Input's extension is mp4: give it the same name
    g.out("out2").data = { ...g.out("out2").data, autoName: { ...DEFAULT_AUTO_NAME, ext: "mkv" } };
    const ser = serialize(g.graph);
    expect(validate(g.graph, ser, negotiate(g.graph)).some((d) => d.message.startsWith("Two outputs write to"))).toBe(true);
  });

  it("gives a duplicated Output the next free suffix", () => {
    const g = videoGraph("C:/v/movie.mp4");
    const d = duplicateNodes(g.nodes, g.edges, ["out"], { newId: (k) => `${k}-copy` });
    expect((d.nodes[0].data as MuxerNodeData).autoName?.suffix).toBe(" recode-2");
    expect(g.out().data.autoName?.suffix).toBe(" recode");
  });
});
