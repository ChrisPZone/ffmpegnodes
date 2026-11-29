import { describe, expect, it } from "vitest";
import type { GEdge, GNode, ProbeResult } from "../model/types";
import { newFilterData, newInputData, newMuxerData, newPreviewData } from "../nodes/defs";
import { encoder, pushNode } from "../test/fixtures";
import { PREVIEW_HEIGHT, previewPad, previewsFor } from "./addPreview";

const probe = (...types: ("video" | "audio")[]): ProbeResult => ({
  streams: types.map((codec_type, index) => ({ index, codec_type, codec_name: codec_type === "video" ? "h264" : "aac" })),
  format: {},
});
const node = (id: string, data: GNode["data"]): GNode => ({ id, position: { x: 100, y: 500 }, data });

describe("previewPad", () => {
  it("finds the first video frames output", () => {
    expect(previewPad(node("i", { ...newInputData("a.mp4"), probe: probe("video", "audio") }))).toBe("f0");
    expect(previewPad(node("i", { ...newInputData("a.mp4"), probe: probe("audio", "video") }))).toBe("f1");
    expect(previewPad(node("s", newFilterData("scale")))).toBe("out");
  });

  it("skips nodes without one", () => {
    const nodes: GNode[] = [];
    pushNode(nodes, [] as GEdge[], "e", encoder("video"));
    expect(previewPad(nodes[0])).toBeUndefined();
    expect(previewPad(node("a", newFilterData("volume")))).toBeUndefined();
    expect(previewPad(node("i", { ...newInputData("a.wav"), probe: probe("audio") }))).toBeUndefined();
    expect(previewPad(node("m", newMuxerData()))).toBeUndefined();
    expect(previewPad(node("p", newPreviewData()))).toBeUndefined();
  });
});

describe("previewsFor", () => {
  it("adds a wired Preview above each node that has a video output", () => {
    const nodes = [node("s", newFilterData("scale")), node("v", newFilterData("volume"))];
    const r = previewsFor(nodes, ["s", "v"], (k) => `${k}-1`);
    expect(r.nodes).toEqual([{ id: "preview-1", position: { x: 100, y: 500 - PREVIEW_HEIGHT - 24 }, data: newPreviewData() }]);
    expect(r.edges).toEqual([{ id: "e-s.out-preview-1.in", source: "s", sourceHandle: "out", target: "preview-1", targetHandle: "in" }]);
  });
});
