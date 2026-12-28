import { describe, expect, it } from "vitest";
import type { EncoderParamsNodeData, FilterNodeData, GEdge, GNode, Graph, InputNodeData, MuxerNodeData, NodeData, ParamValues, ProbeResult, SelectorNodeData } from "../model/types";
import { newFilterData, newHdr10PlusData, newInputData, newMuxerData, newPreviewData, newSelectorData } from "../nodes/defs";
import { parseFilterHelp } from "../nodes/defs/generic";
import { serialize } from "../serializer";
import { formatCommand } from "../serializer/shellQuote";
import { encoder, paramsIdOf, pushNode } from "../test/fixtures";
import { buildImportGraph } from "./build";
import { readCommand } from "./importCommand";
import { mergeIntoGraph, type MergeResult } from "./merge";

const PROBE: ProbeResult = {
  format: { duration: "10.0", format_name: "matroska,webm" },
  streams: [
    { index: 0, codec_type: "video", codec_name: "h264", width: 3840, height: 2160, pix_fmt: "yuv420p", avg_frame_rate: "24000/1001" },
    { index: 1, codec_type: "audio", codec_name: "eac3", sample_rate: "48000", channels: 6, channel_layout: "5.1", tags: { language: "ger" } },
    { index: 2, codec_type: "audio", codec_name: "ac3", sample_rate: "48000", channels: 2, channel_layout: "stereo", tags: { language: "eng" } },
    { index: 3, codec_type: "subtitle", codec_name: "subrip", tags: { language: "eng" } },
  ],
};
const LOGO: ProbeResult = { format: { format_name: "png_pipe" }, streams: [{ index: 0, codec_type: "video", codec_name: "png", width: 200, height: 100, pix_fmt: "rgba" }] };

const HELP = {
  acrossover: parseFilterHelp(`Filter acrossover
  Split audio into per-band streams.
    Inputs:
       #0: default (audio)
    Outputs:
        dynamic (depending on the options)
acrossover AVOptions:
   split             <string>     ..F.A...... Split frequencies. (default "500")
`),
};

let ids = 0;
const newId = (kind: string) => `${kind}-n${ids++}`;

/** Nodes, then wires as "node.pad>node.pad". */
function make(nodes: Record<string, NodeData>, wires: string[]): Graph {
  const g: Graph = { nodes: [], edges: [] };
  for (const [id, d] of Object.entries(nodes)) pushNode(g.nodes, g.edges, id, d);
  g.nodes.forEach((n, i) => (n.position = { x: 10 + i * 300, y: 10 }));
  for (const w of wires) {
    const [a, b] = w.split(">").map((x) => x.split("."));
    g.edges.push({ id: w, source: a[0], sourceHandle: a[1], target: b[0], targetHandle: b[1] });
  }
  return g;
}
const input = (path = "C:/v/in.mkv", options: Partial<InputNodeData["options"]> = {}): InputNodeData => {
  const d = newInputData(path);
  return { ...d, probe: PROBE, probedPath: path, options: { ...d.options, ...options } };
};
const filter = (id: string, params: ParamValues = {}): FilterNodeData => ({ ...newFilterData(id), params: { ...newFilterData(id).params, ...params } });
const enc = (media: "video" | "audio", codec: string, params: ParamValues = {}, extra: { key: string; value: string }[] = []) => {
  const e = encoder(media, codec);
  return { ...e, params: { ...e.params, ...params }, extra };
};
const out = (n: number, path = "C:/v/out.mkv", more: Partial<MuxerNodeData> = {}): MuxerNodeData => ({
  ...newMuxerData(path),
  slots: Array.from({ length: n + 1 }, (_, i) => ({ id: `s${i}`, language: "", title: "", disposition: "", tag: "" })),
  nextSlot: n + 1,
  ...more,
});

const command = (g: Graph) => formatCommand("ffmpeg", serialize(g, { instanceIds: true }).args, "posix");
const probesFor = (text: string) => readCommand(text).inputs.map((i) => (i.path.endsWith(".png") ? LOGO : PROBE));

/** Merges the graph's own command after `edit`, and checks that the result writes the edited command. */
function merge(g: Graph, edit: (cmd: string) => string, check = true): MergeResult {
  const before = JSON.stringify(g);
  const own = command(g);
  const text = edit(own);
  const r = mergeIntoGraph(g, readCommand(text), { help: HELP, probes: probesFor(text) }, newId);
  expect(JSON.stringify(g), "the graph itself is not changed").toBe(before);
  if (check) {
    expect(r.blocked).toBeUndefined();
    expect(text === own || r.graph !== g).toBe(true);
    expect(r.notes.filter((n) => n.text.includes("still differs") || n.text.includes("can't be checked"))).toEqual([]);
    // the same command as importing the answer on its own
    const alone = buildImportGraph(readCommand(text), { help: HELP, probes: probesFor(text) }, newId).graph;
    expect(plain(r.graph)).toEqual(plain(alone));
    const nodes = new Set(r.graph.nodes.map((n) => n.id));
    expect(r.graph.edges.every((e) => nodes.has(e.source) && nodes.has(e.target))).toBe(true);
    expect(new Set(r.graph.edges.map((e) => `${e.target}.${e.targetHandle}`)).size, "one wire per pad").toBe(r.graph.edges.length);
  }
  return r;
}
/** The arguments without the "@" names; HDR10+ Outputs with their real path. */
const plain = (g: Graph) => serialize(g, { instanceIds: true }).args.map((a) => a.replace(/@[\w.~-]+/g, ""));

const get = <D extends NodeData = NodeData>(g: Graph, id: string) => g.nodes.find((n) => n.id === id)?.data as D;
const from = (g: Graph, id: string, pad: string) => {
  const e = g.edges.find((x) => x.target === id && x.targetHandle === pad) as GEdge | undefined;
  return e && `${e.source}.${e.sourceHandle}`;
};
const added = (before: Graph, r: MergeResult) => r.graph.nodes.filter((n) => !before.nodes.some((o) => o.id === n.id));
const kinds = (list: GNode[]) => list.map((n) => (n.data.kind === "filter" ? (n.data as FilterNodeData).defId : n.data.kind)).sort();

/** video: scale → x265; audio 1 copied. */
const simple = () =>
  make(
    { in: input(), sc: filter("scale", { w: "1920", h: "-2" }), v: enc("video", "libx265", { crf: 20 }), o: out(2) },
    ["in.f0>sc.in", "sc.out>v.in", "v.out>o.s0", "in.p1>o.s1"],
  );

describe("mergeIntoGraph", () => {
  it("changes nothing for the graph's own command", () => {
    const g = simple();
    const r = merge(g, (c) => c);
    expect(r.graph).toBe(g);
    expect(r.changes).toEqual([]);
  });

  it("changes filter and encoder settings in place", () => {
    const g = simple();
    const r = merge(g, (c) => c.replace("1920", "1280").replace("-crf:v:0 20", "-crf:v:0 24"));
    expect(get<FilterNodeData>(r.graph, "sc").params).toMatchObject({ w: "1280", h: "-2" });
    expect(get<EncoderParamsNodeData>(r.graph, paramsIdOf("v")).params.crf).toBe(24);
    expect(r.graph.nodes.map((n) => [n.id, n.position])).toEqual(g.nodes.map((n) => [n.id, n.position]));
    expect(r.changes.map((c) => [c.nodeId, c.kind, c.lines.length])).toEqual([["sc", "changed", 1], [paramsIdOf("v"), "changed", 1]]);
  });

  it("works when the answer drops the @ names", () => {
    const g = simple();
    const r = merge(g, (c) => c.replace("@sc", "").replace("1920", "1280"));
    expect(added(g, r)).toEqual([]);
    expect(get<FilterNodeData>(r.graph, "sc").params.w).toBe("1280");
  });

  it("inserts, replaces and removes filters", () => {
    const g = simple();
    const ins = merge(g, (c) => c.replace("scale@sc=1920:-2", "crop=1920:800:0:0,scale@sc=1920:-2,hqdn3d"));
    expect(kinds(added(g, ins))).toHaveLength(2);
    expect(from(ins.graph, "sc", "in")).toBe(`${added(g, ins).find((n) => (n.data as FilterNodeData).defId === "crop")!.id}.out`);
    const swap = merge(g, (c) => c.replace("scale@sc=1920:-2", "crop@sc=1920:800:0:0"));
    expect(get<FilterNodeData>(swap.graph, "sc").defId).toBe("crop");
    expect(added(g, swap)).toEqual([]);
    const gone = merge(g, (c) => c.replace(/-filter_complex \S+ /, "").replace(/-map ["']?\[v\]["']?/, "-map 0:v"));
    expect(get(gone.graph, "sc")).toBeUndefined();
    expect(from(gone.graph, "v", "in")).toBe("in.f0");
    expect(gone.changes.find((c) => c.kind === "removed")?.nodeId).toBe("sc");
  });

  it("places new nodes on free spots", () => {
    const g = simple();
    const r = merge(g, (c) => c.replace("scale@sc=1920:-2", "crop=1920:800:0:0,scale@sc=1920:-2,hqdn3d"));
    const at = r.graph.nodes.map((n) => n.position);
    at.forEach((p, i) => at.slice(i + 1).forEach((q) => expect(Math.abs(p.x - q.x) >= 235 || Math.abs(p.y - q.y) >= 125).toBe(true)));
  });

  it("changes the codec and extra options", () => {
    const g = make({ in: input(), v: enc("video", "libx264", { crf: 20 }, [{ key: "x264-params", value: "a=1" }]), o: out(1) }, ["in.f0>v.in", "v.out>o.s0"]);
    const more = merge(g, (c) => c.replace("a=1", "a=2"));
    expect(JSON.stringify(get(more.graph, paramsIdOf("v")))).toContain("a=2");
    const codec = merge(g, (c) => c.replace(/-c:v:0.*?a=1'?/, "-c:v:0 libx265 -crf:v:0 22"));
    expect(get<EncoderParamsNodeData>(codec.graph, paramsIdOf("v"))).toMatchObject({ codec: "libx265", params: { crf: 22 }, extra: [] });
    expect(added(g, codec)).toEqual([]);
  });

  it("adds, removes, reorders and recodes streams", () => {
    const g = simple();
    const tail = (c: string, streams: string) => c.replace(/-map 0:a:0.*?(?=\S+out\.mkv)/, `${streams} `);
    const more = merge(g, (c) => tail(c, "-map 0:a:0 -c:a:0 copy -map 0:a:1 -c:a:1 copy -metadata:s:a:1 title=Two"));
    expect(from(more.graph, "o", "s1")).toBe("in.p1");
    const slots = get<MuxerNodeData>(more.graph, "o").slots;
    expect(slots).toHaveLength(4);
    expect(slots[2].title).toBe("Two");
    expect(from(more.graph, "o", slots[2].id)).toBe("in.p2");
    const less = merge(g, (c) => tail(c, ""));
    expect(get<MuxerNodeData>(less.graph, "o").slots.map((s) => s.id)).not.toContain("s1");
    const swapped = merge(more.graph, (c) => tail(c, "-map 0:a:1 -c:a:0 copy -metadata:s:a:0 title=Two -map 0:a:0 -c:a:1 copy"));
    expect(added(more.graph, swapped)).toEqual([]);
    expect(from(swapped.graph, "o", get<MuxerNodeData>(swapped.graph, "o").slots[1].id)).toBe("in.p2");
    const recoded = merge(g, (c) => tail(c, "-map 0:a:0 -c:a:0 aac -b:a:0 192k"));
    expect(kinds(added(g, recoded))).toEqual(["encoder", "encparams"]);
    const back = merge(recoded.graph, (c) => tail(c, "-map 0:a:0 -c:a:0 copy"));
    expect(kinds(back.graph.nodes)).toEqual(kinds(g.nodes));
  });

  it("changes Input options and the output path, and flags files", () => {
    const g = simple();
    const r = merge(g, (c) => c.replace("-i ", "-ss 5 -hwaccel cuda -i ").replace("out.mkv", "small.mkv"));
    expect(get<InputNodeData>(r.graph, "in").options).toMatchObject({ ss: "5", hwaccel: "cuda" });
    expect(get<MuxerNodeData>(r.graph, "o").path).toBe("C:/v/small.mkv");
    expect(r.changes.find((c) => c.nodeId === "o")?.warning).toContain("small.mkv");
  });

  it("adds an Input with an overlay, and a second Output", () => {
    const g = simple();
    const logo = merge(g, (c) => c.replace("in.mkv", "in.mkv -i C:/v/logo.png").replace(/(\[0:v\])(scale@sc=1920:-2)(\[v\])/, "$1$2[b];[b][1:v]overlay=10:10$3"));
    expect(kinds(added(g, logo))).toEqual(["input", "overlay"]);
    expect(logo.changes.some((c) => c.warning?.includes("logo.png"))).toBe(true);
    const two = merge(g, (c) => `${c} -map 0:a:1 -c:a:0 aac -b:a:0 128k C:/v/audio.m4a`);
    expect(kinds(added(g, two))).toEqual(["encoder", "encparams", "muxer"]);
    const one = merge(two.graph, (c) => c.replace(/ -map 0:a:1 .*audio\.m4a/, ""));
    expect(kinds(one.graph.nodes)).toEqual(kinds(g.nodes));
  });

  it("keeps a node that writes several filters while they don't change, and replaces it when they do", () => {
    const g = make({ in: input(), t: filter("trim", { start: "1" }), sc: filter("scale", { w: "1920" }), v: enc("video", "libx264"), o: out(1) }, ["in.f0>t.in", "t.out>sc.in", "sc.out>v.in", "v.out>o.s0"]);
    expect(command(g)).toContain("setpts@t.2");
    const kept = merge(g, (c) => c.replace("1920", "1280"));
    expect(get<FilterNodeData>(kept.graph, "t")).toBe(get(g, "t"));
    const r = merge(g, (c) => c.replace(/start=1\b/, "start=3"));
    expect(get(r.graph, "sc")).toBe(get(g, "sc"));
    expect(command(r.graph)).toContain("start=3");
  });

  it("splits encoders and parameters nodes that no longer agree", () => {
    const p = enc("video", "libx264", { crf: 20 });
    const g = make({ in: input(), sc: filter("scale", { w: "1280" }), a: p, b: { kind: "encoder", media: "video" }, o: out(2) }, ["in.f0>a.in", "in.f0>sc.in", "sc.out>b.in", "a.out>o.s0", "b.out>o.s1"]);
    g.edges.push({ id: "share", source: paramsIdOf("a"), sourceHandle: "params", target: "b", targetHandle: "params" });
    const both = merge(g, (c) => c.replace("-crf:v:0 20", "-crf:v:0 22").replace("-crf:v:1 20", "-crf:v:1 22"));
    expect(added(g, both)).toEqual([]);
    const one = merge(g, (c) => c.replace("-crf:v:1 20", "-crf:v:1 26"));
    expect(kinds(added(g, one))).toEqual(["encparams"]);
    expect(get<EncoderParamsNodeData>(one.graph, paramsIdOf("a")).params.crf).toBe(20);

    const two = make({ in: input(), a: p, o: out(1), o2: out(1, "C:/v/two.mkv") }, ["in.f0>a.in", "a.out>o.s0", "a.out>o2.s0"]);
    const split = merge(two, (c) => c.replace(/(.*)-crf:v:0 20/, "$1-crf:v:0 30"));
    expect(kinds(added(two, split))).toEqual(["encoder", "encparams"]);
    expect(from(split.graph, "o", "s0")).toBe("a.out");
  });
});

describe("mergeIntoGraph keeps what the command doesn't show", () => {
  const sel = (d: Partial<SelectorNodeData>): SelectorNodeData => ({ ...newSelectorData("audio"), ...d });

  it("keeps Selectors, also behind an inserted filter", () => {
    const g = make({ in: input(), s: sel({ languages: "eng" }), a: enc("audio", "aac"), o: out(1) }, ["in.streams>s.src", "s.frames>a.in", "a.out>o.s0"]);
    const r = merge(g, (c) => c.replace("-map 0:a:1", "-filter_complex [0:a:1]volume=2[a] -map [a]"));
    const [vol] = added(g, r);
    expect(from(r.graph, vol.id, "in0") ?? from(r.graph, vol.id, "in")).toBe("s.frames");
    expect(from(r.graph, "s", "src")).toBe("in.streams");
    const copy = merge(g, (c) => c.replace(/-c:a:0 aac.*?(?=\S+out\.mkv)/, "-c:a:0 copy "));
    expect(from(copy.graph, "o", get<MuxerNodeData>(copy.graph, "o").slots[0].id)).toBe("s.packets");
    const other = merge(g, (c) => c.replace("0:a:1", "0:a:0"));
    expect(get(other.graph, "s")).toBeUndefined();
    expect(from(other.graph, "a", "in")).toBe("in.f1");
  });

  it("changes repeated nodes together, and refuses different changes", () => {
    const g = make(
      { in: input(), s: sel({ take: "all" }), vol: filter("volume", { volume: "2" }), a: enc("audio", "aac", { b: "192k" }), o: out(1) },
      ["in.streams>s.src", "s.frames>vol.in", "vol.out>a.in", "a.out>o.s0"],
    );
    expect(command(g)).toContain("volume@vol~1");
    const all = merge(g, (c) => c.replace(/(volume@vol(~1)?=(volume=)?)2/g, "$13"));
    expect(added(g, all)).toEqual([]);
    expect(String(get<FilterNodeData>(all.graph, "vol").params.volume)).toBe("3");
    for (const edit of [
      (c: string) => c.replace(/(volume@vol=(volume=)?)2/, "$13"),
      (c: string) => c.replace(/-map ["']?\[a1\]["']? .*?(?=\S+out\.mkv)/, ""),
    ]) {
      const r = merge(g, edit, false);
      expect(r.blocked).toContain("Selector");
      expect(r.graph).toBe(g);
    }
  });

  it("keeps disabled Outputs, Previews, automatic names and unused nodes", () => {
    const g = make(
      {
        in: input(),
        sc: filter("scale", { w: "1920" }),
        v: enc("video", "libx265"),
        o: out(1, "", { autoName: { dir: "", prefix: "", suffix: " recode", ext: "" } }),
        off: out(1, "C:/v/off.mkv", { disabled: true }),
        p: newPreviewData(),
        spare: filter("hqdn3d"),
      },
      ["in.f0>sc.in", "sc.out>v.in", "v.out>o.s0", "in.p1>off.s0", "sc.out>p.in"],
    );
    const r = merge(g, (c) => c.replace("1920", "1280"));
    expect(get(r.graph, "o")).toBe(get(g, "o"));
    expect(get(r.graph, "off")).toBe(get(g, "off"));
    expect(get(r.graph, "spare")).toBeDefined();
    const gone = merge(g, (c) => c.replace(/-filter_complex \S+ /, "").replace(/-map ["']?\[v\]["']?/, "-map 0:v"));
    expect(from(gone.graph, "p", "in")).toBe("in.f0");
  });

  it("measures HDR10+ behind an inserted filter", () => {
    const g = make({ in: input(), v: enc("video", "libx265", { pix_fmt: "yuv420p10le" }), h: newHdr10PlusData(), o: out(1) }, ["in.f0>v.in", "v.out>h.in", "in.f0>h.frames", "h.out>o.s0"]);
    const text = command(g).replace("-map 0:v", "-filter_complex [0:v]scale=1920:-2[v] -map [v]");
    const r = mergeIntoGraph(g, readCommand(text), { help: HELP, probes: [PROBE] }, newId);
    const [sc] = added(g, r);
    expect(from(r.graph, "v", "in")).toBe(`${sc.id}.out`);
    expect(from(r.graph, "h", "frames")).toBe(`${sc.id}.out`);
    expect(from(r.graph, "o", "s0")).toBe("h.out");
  });

  it("keeps the scale's Fit mode and GPU steps the serializer adds", () => {
    const g = make(
      { in: input("C:/v/in.mkv", { hwaccel: "vulkan" }), sc: filter("scale", { mode: "fit", long: 1280 }), v: enc("video", "hevc_vulkan"), o: out(1) },
      ["in.f0>sc.in", "sc.out>v.in", "v.out>o.s0"],
    );
    const r = merge(g, (c) => c.replace(/(-qp:v:0) \d+/, "$1 33"));
    expect(get(r.graph, "sc")).toBe(get(g, "sc"));
    expect(added(g, r)).toEqual([]);
  });
});

describe("mergeIntoGraph refuses", () => {
  it("without a base, with a broken command or an unreadable file", () => {
    const run = (g: Graph, text: string, probes: (ProbeResult | undefined)[] = [PROBE]) => mergeIntoGraph(g, readCommand(text), { help: HELP, probes }, newId).blocked;
    expect(run({ nodes: [], edges: [] }, "ffmpeg -i a.mkv b.mkv")).toContain("no Output");
    expect(run(simple(), "ffmpeg -i C:/v/in.mkv -map [x] C:/v/out.mkv")).toContain("can't be read");
    expect(run(simple(), "ffmpeg -i C:/v/nope.mkv C:/v/out.mkv", [undefined])).toContain("nope.mkv");
  });

  it("to change the file of a batch", () => {
    const g = simple();
    (get<InputNodeData>(g, "in") as InputNodeData).batch = { items: ["C:/v/*.mkv"] };
    expect(merge(g, (c) => c.replace("in.mkv", "other.mkv"), false).blocked).toContain("batch");
  });
});

describe("mergeIntoGraph review cases", () => {
  const share = (g: Graph, params: string, to: string) => g.edges.push({ id: `share-${to}`, source: params, sourceHandle: "params", target: to, targetHandle: "params" });

  it("warns when a disabled Output shares what changes", () => {
    const g = make({ in: input(), v: enc("video", "libx264", { crf: 20 }), w: { kind: "encoder", media: "video" }, o: out(1), off: out(1, "C:/v/off.mkv", { disabled: true }) }, ["in.f0>v.in", "in.f0>w.in", "v.out>o.s0", "w.out>off.s0"]);
    share(g, paramsIdOf("v"), "w");
    expect(merge(g, (c) => c.replace("-crf:v:0 20", "-crf:v:0 24")).notes.map((n) => n.text).join()).toContain("off.mkv");
    expect(merge(g, (c) => c.replace("out.mkv", "x.mkv")).notes.map((n) => n.text).join()).not.toContain("off.mkv");
  });

  it("refuses different streams behind one HDR10+ node", () => {
    const g = make({ in: input(), v: enc("video", "libx265", { crf: 20 }), h: newHdr10PlusData(), o: out(1), o2: out(1, "C:/v/two.mkv") }, ["in.f0>v.in", "v.out>h.in", "in.f0>h.frames", "h.out>o.s0", "h.out>o2.s0"]);
    expect(merge(g, (c) => c.replace(/(.*)-crf:v:0 20/, "$1-crf:v:0 30"), false).blocked).toContain("HDR10+");
    const both = merge(g, (c) => c.replace(/-crf:v:0 20/g, "-crf:v:0 30"));
    expect(added(g, both)).toEqual([]);
  });

  it("refuses to reorder the copies of a Selector's streams", () => {
    const g = make({ in: input(), s: { ...newSelectorData("audio"), take: "all" }, a: enc("audio", "aac"), o: out(1) }, ["in.streams>s.src", "s.frames>a.in", "a.out>o.s0"]);
    expect(merge(g, (c) => c.replace("0:a:0", "0:a:X").replace("0:a:1", "0:a:0").replace("0:a:X", "0:a:1"), false).blocked).toContain("Selector");
    expect(merge(g, (c) => c.replace("-map 0:a:1", "-map 0:v -c:v copy -map 0:a:1"), false).blocked).toContain("Selector");
    expect(merge(g, (c) => c.replace("-map 0:a:0", "-map 0:v -c:v copy -map 0:a:0")).changes.map((c) => c.nodeId)).toEqual(["o"]);
  });

  it("never drops a batch Input, and keeps a renamed one next to a new one", () => {
    const edit = (c: string) => c.replace("in.mkv", "other.mkv -i C:/v/logo.png").replace(/(\[0:v\])(scale@sc=1920:-2)(\[v\])/, "$1$2[b];[b][1:v]overlay=10:10$3");
    const g = simple();
    const r = merge(g, edit);
    expect(get<InputNodeData>(r.graph, "in").path).toBe("C:/v/other.mkv");
    get<InputNodeData>(g, "in").batch = { items: ["C:/v/*.mkv"] };
    expect(merge(g, edit, false).blocked).toContain("batch");
    expect(merge(g, () => "ffmpeg -i C:/v/logo.png -i C:/v/logo.png -map 0:v -map 1:v C:/v/out.mkv", false).blocked).toContain("batch");
  });

  it("keeps an Output that is renamed while another is added", () => {
    const g = make({ in: input(), v: enc("video", "libx265", { crf: 20 }), h: newHdr10PlusData(), o: out(1, "C:/v/out.mkv", { overwrite: false }) }, ["in.f0>v.in", "v.out>h.in", "in.f0>h.frames", "h.out>o.s0"]);
    const r = merge(g, (c) => `${c.replace("out.mkv", "first.mkv")} -map 0:a:0 -c:a copy C:/v/audio.mka`);
    expect(get<MuxerNodeData>(r.graph, "o")).toMatchObject({ path: "C:/v/first.mkv", overwrite: false });
    expect(from(r.graph, "o", "s0")).toBe("h.out");
    expect(kinds(added(g, r))).toEqual(["muxer"]);
  });

  it("lists a wire that moves to another output of the same filter", () => {
    const cs = "ffmpeg -i C:/v/in.mkv -filter_complex [0:a:1]acrossover=split=1500[l][r];[l]volume=2[x] -map [x] -c:a:0 flac -map [r] -c:a:1 flac C:/v/out.mkv";
    const quoted = (t: string) => t.replace(/-filter_complex (\S+)/, '-filter_complex "$1"');
    const g = buildImportGraph(readCommand(quoted(cs)), { help: HELP, probes: [PROBE] }, newId).graph;
    const r = merge(g, () => quoted(cs.replace("[l]volume", "[r]volume").replace("-map [r]", "-map [l]")));
    expect(r.changes.length).toBeGreaterThan(0);
  });
});

describe("mergeIntoGraph adds an Output", () => {
  const graph = () =>
    make(
      { in: input(), s: { ...newSelectorData("audio"), take: "one" }, big: filter("scale", { w: "1920", h: "-2" }), v: enc("video", "libx264", { crf: 22 }), a: enc("audio", "aac"), o: out(2, "C:/v/big.mp4"), o2: out(1, "C:/v/sound.m4a") },
      ["in.streams>s.src", "in.f0>big.in", "big.out>v.in", "s.frames>a.in", "v.out>o.s0", "a.out>o.s1", "a.out>o2.s0"],
    );
  const added = (g: Graph, r: MergeResult) => r.graph.nodes.filter((n) => !g.nodes.some((x) => x.id === n.id)).map((n) => n.data.kind).sort();
  const audio = (cmd: string) => /-map 0:\S+ -c:a:0 aac.*?(?= -movflags| '?C:)/.exec(cmd)![0];

  it("which takes the encoder that makes its stream already", () => {
    const g = graph();
    const r = merge(g, (c) => `${c} -map 0:v -c:v copy ${audio(c)} C:/v/more.mkv`);
    expect(added(g, r)).toEqual(["muxer"]);
    expect(r.graph.edges.filter((e) => e.source === "a")).toHaveLength(3);
  });

  it("with its own encoder when the settings differ", () => {
    const g = graph();
    const r = merge(g, (c) => `${c} ${audio(c)} -ac:a:0 1 C:/v/more.mka`);
    expect(added(g, r)).toEqual(["encoder", "encparams", "muxer"]);
  });

  it("with its own encoder when the frames differ", () => {
    const g = graph();
    const r = merge(g, (c) => `${c} -map 0:a:1 ${audio(c).replace(/^-map \S+ /, "")} C:/v/more.mka`);
    expect(added(g, r)).toEqual(["encoder", "muxer"]);
  });

  it("twice with the same new stream", () => {
    const g = graph();
    const more = "-map 0:a:1 -c:a:0 libopus -b:a:0 96k";
    const r = merge(g, (c) => `${c} ${more} C:/v/a.mka ${more} C:/v/b.mka`);
    expect(added(g, r)).toEqual(["encoder", "encparams", "muxer", "muxer"]);
  });
});

describe("mergeIntoGraph with the same filter written once per Output", () => {
  const paths = [1, 2, 3, 4].map((n) => `C:/v/${n}.mp4`);
  /** Four Outputs with their own video encoder and one shared audio encoder. */
  const graph = (more: Record<string, NodeData> = {}, audio = ["in.f1>a.in"]) =>
    make(
      { in: input(), a: enc("audio", "aac", { b: "192k" }), ...more, ...Object.fromEntries(paths.flatMap((p, i) => [[`v${i}`, enc("video", "libx264", { crf: 20 + i })], [`o${i}`, out(2, p)]])) },
      [...audio, ...paths.flatMap((_, i) => [`in.f0>v${i}.in`, `v${i}.out>o${i}.s0`, `a.out>o${i}.s1`])],
    );
  /** Every Output's audio goes through `chain(k)`, written once per Output. */
  const perOutput = (chain: (k: number) => string) => (c: string) => {
    let k = 0;
    const cmd = c.replace(/ -filter_complex (\S+|'[^']*')/, "").replace(/-map (0:a:0|["']?\[\w+\]["']?)(?= -c:a)/g, () => `-map '[t${k++}]'`);
    expect(k).toBe(4);
    return cmd.replace(/ -map /, ` -filter_complex '${paths.map((_, i) => `[0:a:0]${chain(i)}[t${i}]`).join(";")}' -map `);
  };
  const clean = (r: MergeResult) => {
    expect(r.blocked).toBeUndefined();
    expect(r.notes).toEqual([]);
  };

  it("adds it once and keeps the shared encoder", () => {
    const g = graph();
    const r = merge(g, perOutput(() => "atempo=1.5"), false);
    clean(r);
    expect(kinds(added(g, r))).toHaveLength(1);
    expect(from(r.graph, "a", "in")).toBe(`${added(g, r)[0].id}.out0`);
    expect(paths.map((_, i) => from(r.graph, `o${i}`, "s1"))).toEqual(paths.map(() => "a.out"));
    expect(command(r.graph)).toContain("asplit=4");
  });

  it("adds a chain once", () => {
    const g = graph();
    const r = merge(g, perOutput(() => "atempo=1.5,volume=2"), false);
    clean(r);
    expect(added(g, r)).toHaveLength(2);
    expect(command(r.graph).match(/atempo/g)).toHaveLength(1);
  });

  it("uses the graph's own filter when it is the same", () => {
    const g = graph({ vol: filter("volume", { volume: "2" }) }, ["in.f1>vol.in", "vol.out>a.in"]);
    const r = merge(g, perOutput((k) => (k ? "volume=2" : "volume@vol=2")), false);
    clean(r);
    expect(added(g, r)).toEqual([]);
    expect(from(r.graph, "a", "in")).toBe("vol.out");
  });

  it("keeps filters apart that differ", () => {
    const g = graph();
    const r = merge(g, perOutput((k) => (k < 2 ? "atempo=1.5" : "atempo=2")), false);
    clean(r);
    expect(kinds(added(g, r)).filter((k) => k === "encoder")).toHaveLength(1);
    expect(command(r.graph).match(/atempo/g)).toHaveLength(2);
  });
});

describe("any command into any graph", () => {
  const IN = "-i C:/v/in.mkv";
  const COMMANDS = [
    `${IN} -map 0:v -c:v copy -map 0:a:0 -c:a copy C:/v/a.mkv`,
    `${IN} -map 0:v -c:v libx264 -crf 20 -vf scale=1280:-2 -map 0:a:1 -c:a aac -b:a 192k -movflags +faststart C:/v/a.mp4`,
    `${IN} -map 0:v -c:v libx265 -crf 24 -vf "hqdn3d,scale=1280:-2" -map 0:a:0 -c:a:0 copy -map 0:a:1 -c:a:1 copy -metadata:s:a:1 title=Two C:/v/a.mkv`,
    `${IN} -i C:/v/logo.png -filter_complex "[0:v][1:v]overlay=10:10,split=2[a][b];[b]scale=640:-2[c]" -map [a] -c:v libx264 -crf 18 C:/v/a.mkv -map [c] -c:v libx264 -crf 28 C:/v/small.mp4`,
    `-hwaccel cuda -hwaccel_output_format cuda ${IN} -filter_complex "[0:v]scale_cuda=1280:-2[v]" -map [v] -c:v hevc_nvenc -cq 24 -map 0:a -c:a copy C:/v/a.mkv`,
    `-hwaccel vulkan ${IN} -filter_complex "[0:v]trim=start=1,setpts=PTS-STARTPTS[v];[0:a:0]atrim=start=1,asetpts=PTS-STARTPTS,volume=2[a]" -map [v] -c:v hevc_vulkan -map [a] -c:a libopus C:/v/b.mkv`,
    `-ss 3 -t 5 ${IN} -map 0:a:1 -map 0:a:0 -c:a flac -metadata title=Mix C:/v/a.mka`,
    `${IN} -filter_complex "[0:a:0][0:a:1]amix=inputs=2[m]" -map 0:v -c:v copy -map [m] -c:a aac -map 0:s -c:s copy C:/v/a.mkv`,
  ];
  const alone = (text: string) => buildImportGraph(readCommand(`ffmpeg ${text}`), { help: HELP, probes: probesFor(`ffmpeg ${text}`) }, newId).graph;
  COMMANDS.forEach((a, i) =>
    COMMANDS.forEach((b, j) => {
      it(`${i + 1} becomes ${j + 1}`, () => {
        const g = alone(a);
        const r = merge(g, () => `ffmpeg ${b}`, false);
        expect(r.blocked).toBeUndefined();
        expect(r.notes.filter((n) => n.text.includes("merged graph"))).toEqual([]);
        expect(plain(r.graph)).toEqual(plain(alone(b)));
        if (i === j) expect(r.changes).toEqual([]);
      });
    }),
  );
});
