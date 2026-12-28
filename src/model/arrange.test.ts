import { describe, expect, it } from "vitest";
import { newFilterData, newHdr10PlusData, newInputData, newMuxerData, newPreviewData, newSelectorData, PARAMS_PAD } from "../nodes/defs";
import { encoder, paramsIdOf, pushNode } from "../test/fixtures";
import { arrange, type Measure } from "./arrange";
import type { GEdge, GNode, MuxerNodeData, NodeData } from "./types";

const H = 100;
const W = 200;
/** Every node 200×100, output pads at 20, input pads at 60 (parameters at 40). */
const fixed: Measure = { size: () => ({ w: W, h: H }), padY: (_id, pad, side) => (side === "source" ? 20 : pad === PARAMS_PAD ? 40 : 60) };

function build(nodes: Record<string, NodeData>, wires: string[]) {
  const g = { nodes: [] as GNode[], edges: [] as GEdge[] };
  for (const [id, d] of Object.entries(nodes)) pushNode(g.nodes, g.edges, id, d);
  for (const w of wires) {
    const [source, sourceHandle, target, targetHandle] = w.split(/[.>]/);
    g.edges.push({ id: w, source, sourceHandle, target, targetHandle });
  }
  // a messy start: everything scattered
  g.nodes.forEach((n, i) => (n.position = { x: (i * 379) % 900, y: (i * 211) % 700 }));
  return g;
}
const output = (slots: number): MuxerNodeData => ({
  ...newMuxerData("out.mkv"),
  slots: Array.from({ length: slots + 1 }, (_, i) => ({ id: `s${i}`, language: "", title: "", disposition: "", tag: "" })),
  nextSlot: slots + 1,
});
function noOverlap(g: { nodes: GNode[] }, at: Map<string, { x: number; y: number }>, m = fixed) {
  for (const a of g.nodes)
    for (const b of g.nodes) {
      if (a.id >= b.id) continue;
      const [p, q, s, t] = [at.get(a.id)!, at.get(b.id)!, m.size!(a.id)!, m.size!(b.id)!];
      expect(p.x + s.w <= q.x || q.x + t.w <= p.x || p.y + s.h <= q.y || q.y + t.h <= p.y, `${a.id} overlaps ${b.id}`).toBe(true);
    }
}

const recode = () =>
  build(
    { mux: output(2), a: encoder("audio"), f2: newFilterData("crop"), v: encoder("video"), f1: newFilterData("scale"), in: newInputData("a.mkv") },
    ["in.f0>f1.in", "f1.out>f2.in", "f2.out>v.in", "in.f1>a.in", "v.out>mux.s0", "a.out>mux.s1"],
  );

describe("arrange", () => {
  it("puts nodes in columns: Input, filters, parameters, encoders, Output", () => {
    const g = recode();
    const at = arrange(g, fixed);
    const x = (id: string) => at.get(id)!.x;
    expect([x("in"), x("f1"), x("f2"), x(paramsIdOf("v")), x("v"), x("mux")]).toEqual([0, 1, 2, 3, 4, 5].map((c) => c * (W + 90)));
    expect(x("a")).toBe(x("v"));
    noOverlap(g, at);
  });

  it("runs a chain's wires straight, in the Output's stream order, with parameters above", () => {
    const at = arrange(recode(), fixed);
    const y = (id: string) => at.get(id)!.y;
    // output pad at 20, input pad at 60
    expect(y("f1") + 20).toBe(y("f2") + 60);
    expect(y("f2") + 20).toBe(y("v") + 60);
    expect(y("v")).toBeLessThan(y("a"));
    expect(y(paramsIdOf("v")) + H).toBeLessThan(y("v") + 60);
  });

  it("gives the same result when run again, and keeps the top left corner", () => {
    const g = recode();
    const left = Math.min(...g.nodes.map((n) => n.position.x));
    const top = Math.min(...g.nodes.map((n) => n.position.y));
    const at = arrange(g, fixed);
    expect(Math.min(...[...at.values()].map((p) => p.x))).toBe(left);
    expect(Math.min(...[...at.values()].map((p) => p.y))).toBe(top);
    const again = arrange({ ...g, nodes: g.nodes.map((n) => ({ ...n, position: at.get(n.id)! })) }, fixed);
    expect(again).toEqual(at);
  });

  it("keeps Previews above the node they show", () => {
    const g = recode();
    pushNode(g.nodes, g.edges, "p", newPreviewData());
    g.edges.push({ id: "p", source: "f1", sourceHandle: "out", target: "p", targetHandle: "in" });
    const at = arrange(g, fixed);
    expect(at.get("p")).toEqual({ x: at.get("f1")!.x, y: at.get("f1")!.y - H - 24 });
    noOverlap(g, at);
  });

  it("lines up selectors, encoders and Outputs also with HDR10+ in one stream", () => {
    const g = build(
      { in: newInputData("a.mkv"), sv: newSelectorData("video"), sa: newSelectorData("audio"), v: encoder("video"), a: encoder("audio"), hdr: newHdr10PlusData(), mux: output(2), mux2: output(1) },
      ["in.streams>sv.in", "in.streams>sa.in", "sv.frames>v.in", "sv.frames>hdr.frames", "sa.frames>a.in", "v.out>hdr.in", "hdr.out>mux.s0", "a.out>mux.s1", "a.out>mux2.s0"],
    );
    const at = arrange(g, fixed);
    const x = (id: string) => at.get(id)!.x;
    expect(x("sv")).toBe(x("sa"));
    expect(x("v")).toBe(x("a"));
    expect(x("mux")).toBe(x("mux2"));
    expect(x("v")).toBeLessThan(x("hdr"));
    expect(x("hdr")).toBeLessThan(x("mux"));
    noOverlap(g, at);
  });

  it("handles many streams with one parameters node, using estimated sizes", () => {
    const ids = [0, 1, 2, 3, 4, 5];
    const g = build(
      Object.fromEntries([["in", newInputData("a.mkv")], ["mux", output(6)], ...ids.map((i) => [`e${i}`, encoder("audio")])]) as Record<string, NodeData>,
      ids.flatMap((i) => [`in.f${i}>e${i}.in`, `e${i}.out>mux.s${i}`]),
    );
    g.edges = g.edges.filter((e) => e.targetHandle !== PARAMS_PAD).concat(ids.map((i) => ({ id: `p${i}`, source: "e0.params", sourceHandle: PARAMS_PAD, target: `e${i}`, targetHandle: PARAMS_PAD })));
    g.nodes = g.nodes.filter((n) => n.data.kind !== "encparams" || n.id === "e0.params");
    const at = arrange(g);
    const ys = ids.map((i) => at.get(`e${i}`)!.y);
    expect(ys).toEqual([...ys].sort((a, b) => a - b));
    noOverlap(g, at, { size: () => ({ w: 235, h: H }) });
  });

  it("doesn't depend on where the nodes of a connected graph are", () => {
    const g = build(
      { in: newInputData("a.mkv"), f: newFilterData("scale"), v: encoder("video"), w: encoder("video"), m1: output(1), m2: output(1) },
      ["in.f0>f.in", "f.out>v.in", "in.f0>w.in", "v.out>m1.s0", "w.out>m2.s0"],
    );
    const at = arrange(g, fixed);
    const last = g.nodes.length - 1;
    const mirrored = { ...g, nodes: g.nodes.map((n, i) => ({ ...n, position: g.nodes[last - i].position })) };
    expect(arrange(mirrored, fixed)).toEqual(at);
  });

  it("stacks unconnected parts and puts loose nodes in a row below", () => {
    const g = build(
      { i1: newInputData("a"), m1: output(1), i2: newInputData("b"), m2: output(1), l1: newFilterData("scale"), l2: newPreviewData() },
      ["i1.p0>m1.s0", "i2.p0>m2.s0"],
    );
    const at = arrange(g, fixed);
    noOverlap(g, at);
    expect(at.get("i1")!.x).toBe(at.get("i2")!.x);
    expect(at.get("l1")!.y).toBe(at.get("l2")!.y);
    expect(at.get("l1")!.y).toBeGreaterThan(Math.max(at.get("m1")!.y, at.get("m2")!.y));
  });

  it("survives loops, wires to missing nodes and an empty graph", () => {
    const g = build({ a: newFilterData("scale"), b: newFilterData("crop") }, ["a.out>b.in", "b.out>a.in", "gone.out>a.in"]);
    noOverlap(g, arrange(g, fixed));
    expect(arrange({ nodes: [], edges: [] }).size).toBe(0);
  });
});
