import { describe, expect, it } from "vitest";
import { newFilterData, newInputData, newMuxerData, normalizeMuxerSlots } from "../nodes/defs";
import { serialize } from "../serializer";
import { validate } from "../validation/diagnostics";
import { negotiate } from "../validation/negotiate";
import { encoder, paramsIdOf, pushNode } from "../test/fixtures";
import { activeGraph, inactiveNodes } from "./active";
import { gpuResidency } from "./hw";
import type { GEdge, GNode, Graph, MuxerNodeData, NodeData, ProbeResult } from "./types";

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
  disable(id: string) {
    const n = this.nodes.find((x) => x.id === id)!;
    n.data = { ...(n.data as MuxerNodeData), disabled: true };
  }
  get graph(): Graph {
    return { nodes: this.nodes, edges: this.edges };
  }
}

/** Input a → Scale → x264 → out1.mp4, Scale → x265 → test.mkv, and Input b's audio → aac → test.mkv. */
function twoOutputs() {
  const g = new G();
  g.add("a", { ...newInputData("a.mkv"), probe: PROBE });
  g.add("b", { ...newInputData("b.mkv"), probe: PROBE });
  g.add("scale", newFilterData("scale"));
  g.add("v1", encoder("video", "libx264"));
  g.add("v2", encoder("video", "libx265"));
  g.add("aud", encoder("audio", "aac"));
  g.add("out1", newMuxerData("out1.mp4"));
  g.add("test", newMuxerData("test.mkv"));
  g.add("loose", newFilterData("crop"));
  g.link("a", "f0", "scale");
  g.link("scale", "out", "v1");
  g.link("scale", "out", "v2");
  g.link("b", "f1", "aud");
  g.link("v1", "out", "out1");
  g.link("v2", "out", "test");
  g.link("aud", "out", "test");
  return g;
}

describe("disabled Outputs", () => {
  it("marks only what feeds nothing but disabled Outputs", () => {
    const g = twoOutputs();
    expect(inactiveNodes(g.graph).size).toBe(0);
    g.disable("test");
    const off = inactiveNodes(g.graph);
    expect([...off].sort()).toEqual(["aud", paramsIdOf("aud"), "b", "test", "v2", paramsIdOf("v2")].sort());
    for (const id of ["a", "scale", "v1", "out1", "loose"]) expect(off.has(id)).toBe(false);
  });

  it("drops disabled Outputs and their wires, idempotently", () => {
    const g = twoOutputs();
    g.disable("test");
    const once = activeGraph(g.graph);
    expect(once.nodes.map((n) => n.id).sort()).toEqual(["a", "loose", "out1", "scale", "v1", paramsIdOf("v1")].sort());
    expect(once.edges.some((e) => ["test", "v2", "aud", "b"].includes(e.target) || ["v2", "aud", "b"].includes(e.source))).toBe(false);
    expect(activeGraph(once)).toEqual(once);
  });

  it("leaves them out of the command", () => {
    const g = twoOutputs();
    const both = serialize(g.graph).args.join(" ");
    expect(both).toContain("split=2");
    expect(both).toContain("b.mkv");
    g.disable("test");
    const ser = serialize(g.graph);
    const one = ser.args.join(" ");
    expect(ser.outputs.map((o) => o.path)).toEqual(["out1.mp4"]);
    expect(one).not.toContain("split");
    expect(one).not.toContain("b.mkv");
    g.disable("out1");
    expect(serialize(g.graph).diagnostics.map((d) => d.message)).toContain("All Outputs are disabled.");
  });

  it("hides problems of the disabled branch and says the Output is off", () => {
    const g = twoOutputs();
    g.add("broken", encoder("video", "libx264"));
    g.link("broken", "out", "test");
    const run = () => {
      const ser = serialize(g.graph);
      return validate(g.graph, ser, negotiate(g.graph));
    };
    expect(run().some((d) => d.nodeId === "broken" && /no frames input/.test(d.message))).toBe(true);
    g.disable("test");
    const ds = run();
    expect(ds.some((d) => d.nodeId === "broken")).toBe(false);
    expect(ds.filter((d) => d.severity === "error")).toEqual([]);
    expect(ds.find((d) => d.nodeId === "test")?.message).toMatch(/Disabled/);
  });

  it("a CPU encoder on a disabled Output no longer keeps frames off the GPU", () => {
    const g = new G();
    g.add("in", { ...newInputData("a.mkv"), probe: PROBE, options: { ...newInputData("").options, hwaccel: "cuda" } });
    g.add("nv", encoder("video", "hevc_nvenc"));
    g.add("cpu", encoder("video", "libx264"));
    g.add("main", newMuxerData("main.mp4"));
    g.add("test", newMuxerData("test.mp4"));
    g.link("in", "f0", "nv");
    g.link("in", "f0", "cpu");
    g.link("nv", "out", "main");
    g.link("cpu", "out", "test");
    expect(gpuResidency(g.graph).get("in")?.resident).toBe(false);
    g.disable("test");
    expect(gpuResidency(g.graph).get("in")?.resident).toBe(true);
    expect(serialize(g.graph).args).toContain("-hwaccel_output_format");
  });
});
