import { describe, expect, it } from "vitest";
import { newInputData, newMuxerData, normalizeMuxerSlots } from "../nodes/defs";
import { serialize } from "../serializer";
import { encoder, pushNode } from "../test/fixtures";
import { dateSourcePath } from "./outputName";
import { isPlainFilePath, partFilePath, writesPartFile } from "./partFile";
import type { GEdge, GNode, Graph, MuxerNodeData, NodeData, ProbeResult } from "./types";

const PROBE: ProbeResult = {
  format: { duration: "10" },
  streams: [
    { index: 0, codec_type: "video", codec_name: "h264", width: 1920, height: 1080, pix_fmt: "yuv420p", avg_frame_rate: "25/1" },
    { index: 1, codec_type: "audio", codec_name: "aac", sample_rate: "48000", channels: 2, channel_layout: "stereo" },
  ],
};

function graph(outPath: string, extra: Partial<MuxerNodeData> = {}): Graph & { out: () => GNode<MuxerNodeData> } {
  const nodes: GNode[] = [];
  const edges: GEdge[] = [];
  const add = (id: string, data: NodeData) => pushNode(nodes, edges, id, data);
  const link = (source: string, sourceHandle: string, target: string, targetHandle = "in") => {
    const t = nodes.find((n) => n.id === target)!;
    if (t.data.kind === "muxer") targetHandle = t.data.slots[t.data.slots.length - 1].id;
    edges.push({ id: `e${edges.length}`, source, sourceHandle, target, targetHandle });
    if (t.data.kind === "muxer") t.data = normalizeMuxerSlots(t.data, t.id, edges) ?? t.data;
  };
  add("in", { ...newInputData("C:/v/clip.mts"), probe: PROBE });
  add("v", encoder("video", "libx264"));
  add("out", { ...newMuxerData(outPath), ...extra });
  link("in", "f0", "v");
  link("v", "out", "out");
  link("in", "p1", "out");
  return { nodes, edges, out: () => nodes.find((n) => n.id === "out") as GNode<MuxerNodeData> };
}

describe(".part files", () => {
  it("keeps the extension last", () => {
    expect(partFilePath("C:/v/movie.mkv")).toBe("C:/v/movie.part.mkv");
    expect(partFilePath("C:\\v.d\\movie")).toBe("C:\\v.d\\movie.part");
    expect(partFilePath("/v/a.b.mp4")).toBe("/v/a.b.part.mp4");
  });

  it("knows ordinary files", () => {
    expect(isPlainFilePath("C:/v/movie.mkv")).toBe(true);
    expect(isPlainFilePath("movie.mkv")).toBe(true);
    for (const p of ["", "-", "pipe:1", "NUL", "/dev/null", "rtmp://host/live", "srt://h:1", "file:x.mkv", "shot_%04d.png"]) expect(isPlainFilePath(p)).toBe(false);
  });

  it("is on by default, for one ordinary file", () => {
    const d = newMuxerData("C:/v/a.mkv");
    expect(writesPartFile(d, "matroska")).toBe(true);
    expect(writesPartFile({ ...d, partFile: false }, "matroska")).toBe(false);
    expect(writesPartFile({ ...d, path: "C:/v/a.m3u8" }, "hls")).toBe(false);
    expect(writesPartFile({ ...d, path: "C:/v/a_%04d.png" }, "image2")).toBe(false);
    expect(writesPartFile({ ...d, path: "C:/v/still.png", singleImage: true }, "image2")).toBe(true);
  });

  it("is only in the command a job runs", () => {
    const g = graph("C:/v/out.mkv");
    expect(serialize(g).args.at(-1)).toBe("C:/v/out.mkv");
    const ser = serialize(g, { partFiles: true });
    expect(ser.args.at(-1)).toBe("C:/v/out.part.mkv");
    expect(ser.outputs[0]).toMatchObject({ path: "C:/v/out.mkv", partPath: "C:/v/out.part.mkv" });
    expect(serialize(g, { partFiles: true, instanceIds: true }).args.at(-1)).toBe("C:/v/out.mkv");
    const off = serialize(graph("C:/v/out.mkv", { partFile: false }), { partFiles: true });
    expect(off.args.at(-1)).toBe("C:/v/out.mkv");
    expect(off.outputs[0].partPath).toBeUndefined();
  });
});

describe("file dates", () => {
  it("come from the Input behind slot #0", () => {
    const g = graph("C:/v/out.mkv");
    expect(dateSourcePath(g, g.out())).toBe("C:/v/clip.mts");
  });

  it("skip slots without an Input file", () => {
    const g = graph("C:/v/out.mkv");
    // slot #0 from an encoder that nothing feeds (like a generator), then the copied audio
    g.edges = g.edges.filter((e) => e.target !== "v" || e.targetHandle !== "in");
    expect(dateSourcePath(g, g.out())).toBe("C:/v/clip.mts");
    g.edges = g.edges.filter((e) => e.source !== "in" || e.target !== "out");
    expect(dateSourcePath(g, g.out())).toBeUndefined();
  });
});
