import { describe, expect, it } from "vitest";
import { newFilterData, newInputData } from "../nodes/defs";
import { FILTERS_BY_ID } from "../nodes/defs/filters";
import { filterText } from "../serializer/filtergraph";
import { negotiate } from "../validation/negotiate";
import { detectedParams, letterboxAutoDetectPath, letterboxDiagnostics, letterboxOptions, letterboxSource } from "./letterbox";
import type { FilterNodeData, GEdge, GNode, InputNodeData, ParamValues, ProbeResult } from "./types";
import { encoder, pushNode } from "../test/fixtures";

const def = FILTERS_BY_ID.letterbox;
const PROBE: ProbeResult = {
  format: { duration: "60" },
  streams: [{ index: 0, codec_type: "video", codec_name: "h264", width: 1920, height: 1080, pix_fmt: "yuv420p", avg_frame_rate: "25/1" }],
};

function graph(params: ParamValues = {}, extra?: Partial<FilterNodeData>, scaleFirst = false) {
  const nodes: GNode[] = [{ id: "in", position: { x: 0, y: 0 }, data: { ...newInputData("C:/v/movie.mkv"), probe: PROBE } }];
  const edges: GEdge[] = [];
  let from = "in";
  let pad = "f0";
  if (scaleFirst) {
    nodes.push({ id: "sc", position: { x: 0, y: 0 }, data: { ...newFilterData("scale"), params: { w: "1280", h: "720", flags: "" } } });
    edges.push({ id: "e0", source: "in", sourceHandle: "f0", target: "sc", targetHandle: "in" });
    from = "sc";
    pad = "out";
  }
  const base = newFilterData("letterbox");
  nodes.push({ id: "lb", position: { x: 0, y: 0 }, data: { ...base, params: { ...base.params, ...params }, ...extra } });
  pushNode(nodes, edges, "enc", encoder("video", "libx264"));
  edges.push({ id: "e1", source: from, sourceHandle: pad, target: "lb", targetHandle: "in" }, { id: "e2", source: "lb", sourceHandle: "out", target: "enc", targetHandle: "in" });
  return { nodes, edges };
}
const diags = (g: ReturnType<typeof graph>) => {
  const neg = negotiate(g);
  const e = g.edges.find((x) => x.target === "lb")!;
  const f = neg.padFormat(e.source, e.sourceHandle ?? "");
  return letterboxDiagnostics(g, g.nodes.find((n) => n.id === "lb") as GNode<FilterNodeData>, f?.media === "video" ? f : undefined);
};

describe("Remove letterbox node", () => {
  it("emits the same crop as letterbox.py", () => {
    expect(filterText(def, { top: 100, bottom: 110 })).toBe("crop=iw:ih-210:0:100");
    expect(filterText(def, { top: 0, bottom: 0 })).toBe("crop=iw:ih:0:0");
    // detection settings never reach the command
    expect(filterText(def, { top: 2, bottom: 2, samples: 20, blackLevel: 16 })).toBe("crop=iw:ih-4:0:2");
  });

  it("crops the side bars, and only the sides that are on", () => {
    expect(filterText(def, { top: 100, bottom: 110, left: 40, right: 42 })).toBe("crop=iw-82:ih-210:40:100");
    expect(filterText(def, { left: 240, right: 240 })).toBe("crop=iw-480:ih:240:0");
    expect(filterText(def, { top: 100, bottom: 100, left: 40, right: 40, useLeft: false, useBottom: false })).toBe("crop=iw-40:ih-100:0:100");
    expect(negotiate(graph({ top: 100, bottom: 100, left: 240, right: 240, useTop: false })).padFormat("lb", "out")).toMatchObject({ width: 1440, height: 980 });
  });

  it("takes detected bars only for the sides that are on", () => {
    const r = { top: 140, bottom: 138, left: 96, right: 94, width: 1920, height: 1080, usable: 9, sampled: 9 };
    expect(detectedParams({ useLeft: false, left: 12 }, r)).toEqual({ top: 140, bottom: 138, right: 94 });
    expect(detectedParams({}, r)).toEqual({ top: 140, bottom: 138, left: 96, right: 94 });
  });

  it("negotiates the cropped height", () => {
    const g = graph({ top: 100, bottom: 110 });
    expect(negotiate(g).padFormat("lb", "out")).toMatchObject({ width: 1920, height: 870 });
  });

  it("finds its Input stream and maps the detection settings", () => {
    const src = letterboxSource(graph(), "lb")!;
    expect(src.input.id).toBe("in");
    expect(src.stream).toMatchObject({ width: 1920, height: 1080 });
    expect(letterboxOptions({ samples: 9, startPct: 10, endPct: 90, blackLevel: 10, rowContentPct: 5, darkMean: 30 })).toEqual({
      samples: 9,
      startFrac: 0.1,
      endFrac: 0.9,
      blackLevel: 10,
      rowContentFrac: 0.05,
      darkFrameMean: 30,
    });
  });

  it("explains missing, stale and impossible detections", () => {
    expect(diags(graph()).map((d) => d.message)).toEqual(["Bars not detected yet: press Detect."]);
    const ok = { letterbox: { path: "C:/v/movie.mkv", height: 1080, usable: 9, sampled: 9 } };
    expect(diags(graph({ top: 140, bottom: 140 }, ok))).toEqual([]);
    expect(diags(graph({ top: 140, bottom: 140 }, { letterbox: { ...ok.letterbox, path: "C:/v/other.mkv" } }))[0].message).toMatch(/other\.mkv.*movie\.mkv.*Detect again/);
    expect(diags(graph({ top: 140, bottom: 140 }, ok, true))[0].message).toMatch(/1080-line frames, but this node receives 720/);
    expect(diags(graph({ top: 600, bottom: 600 }, ok)).some((d) => d.severity === "error")).toBe(true);
    expect(diags(graph({ top: 141, bottom: 140 }, ok))[0].message).toMatch(/even/);
    expect(diags(graph({ left: 1000, right: 1000 }, ok)).find((d) => d.severity === "error")?.message).toMatch(/Left \+ right/);
    expect(diags(graph({ left: 1000, right: 1000, useRight: false }, ok))).toEqual([]);
    expect(diags(graph({ left: 1, right: 0 }, ok))[0].message).toMatch(/even/);
    const sized = { letterbox: { ...ok.letterbox, width: 1920 } };
    expect(diags(graph({ left: 240, right: 240 }, sized, true))[0].message).toMatch(/1920×1080 frames, but this node receives 1280×720/);
  });
});

describe("Remove letterbox: automatic detection", () => {
  const auto = (g: ReturnType<typeof graph>) => letterboxAutoDetectPath(g, g.nodes.find((n) => n.id === "lb") as GNode<FilterNodeData>);
  const setInput = (g: ReturnType<typeof graph>, patch: Partial<InputNodeData>) => {
    const n = g.nodes.find((x) => x.id === "in")!;
    n.data = { ...(n.data as InputNodeData), ...patch };
  };
  const detected = { path: "C:/v/movie.mkv", height: 1080, usable: 9, sampled: 9 };

  it("detects once when first connected to a probed stream", () => {
    expect(auto(graph())).toBe("C:/v/movie.mkv");
    expect(auto(graph({ top: 140, bottom: 140 }))).toBe("");
    expect(auto(graph({ left: 240 }))).toBe("");
    // a value on a side that is off is not a typed-in bar
    expect(auto(graph({ left: 240, useLeft: false }))).toBe("C:/v/movie.mkv");
    expect(auto(graph({ top: 140, bottom: 140 }, { letterbox: detected }))).toBe("");
  });

  it("detects again when the Input's file changed, once the new file is probed", () => {
    const g = graph({ top: 140, bottom: 140 }, { letterbox: detected });
    setInput(g, { path: "C:/v/other.mkv", probedPath: "C:/v/movie.mkv" });
    expect(auto(g)).toBe("");
    setInput(g, { probing: true });
    expect(auto(g)).toBe("");
    setInput(g, { probing: false, probedPath: "C:/v/other.mkv" });
    expect(auto(g)).toBe("C:/v/other.mkv");
  });

  it("waits while a detection runs and leaves failed ones alone", () => {
    expect(auto(graph({}, { letterbox: { ...detected, path: "C:/v/old.mkv", running: true } }))).toBe("");
    expect(auto(graph({}, { letterbox: { error: "boom" } }))).toBe("");
  });
});
