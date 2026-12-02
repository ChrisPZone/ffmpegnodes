import { describe, expect, it } from "vitest";
import type { GEdge, GNode, Graph, MuxerNodeData, ProbeResult, SelectorNodeData, StreamInfo } from "./types";
import { newHdr10PlusData, newInputData, newMuxerData, newPreviewData, newSelectorData, normalizeMuxerSlots, slotSource } from "../nodes/defs";
import { serialize } from "../serializer";
import { encoder, pushNode } from "../test/fixtures";
import { validate } from "../validation/diagnostics";
import { negotiate } from "../validation/negotiate";
import { letterboxSource } from "./letterbox";
import { insertSelectors } from "../store/addSelectors";
import {
  drawnDiagnostics,
  forEachCopies,
  forEachDiagnostics,
  forEachGroup,
  parseLanguages,
  pickStreams,
  rankStreams,
  resolveSelectors,
  SELECTOR_FRAMES,
  SELECTOR_IN,
  SELECTOR_PACKETS,
  selectorDiagnostics,
  selectorPick,
  STREAMS_PAD,
} from "./selectors";

const sel = (media: SelectorNodeData["media"], patch: Partial<SelectorNodeData> = {}): SelectorNodeData => ({ ...newSelectorData(media), ...patch });

const MOVIE: ProbeResult = {
  format: { duration: "100", format_name: "matroska,webm" },
  streams: [
    { index: 0, codec_type: "video", codec_name: "mjpeg", width: 600, height: 900, disposition: { attached_pic: 1 } },
    { index: 1, codec_type: "video", codec_name: "hevc", width: 3840, height: 2160, pix_fmt: "yuv420p10le", disposition: { default: 1 } },
    { index: 2, codec_type: "audio", codec_name: "aac", channels: 2, channel_layout: "stereo", tags: { language: "eng" } },
    { index: 3, codec_type: "audio", codec_name: "truehd", channels: 8, channel_layout: "7.1", tags: { language: "eng" } },
    { index: 4, codec_type: "audio", codec_name: "ac3", channels: 6, channel_layout: "5.1(side)", tags: { language: "eng", title: "Director's Commentary" } },
    { index: 5, codec_type: "audio", codec_name: "ac3", channels: 2, channel_layout: "stereo", tags: { language: "deu" } },
    { index: 6, codec_type: "audio", codec_name: "eac3", channels: 6, channel_layout: "5.1(side)", tags: { language: "ger", BPS: "768000" } },
    { index: 7, codec_type: "audio", codec_name: "eac3", channels: 6, channel_layout: "5.1(side)", tags: { language: "ger", BPS: "640000" } },
    { index: 8, codec_type: "subtitle", codec_name: "hdmv_pgs_subtitle", tags: { language: "eng" } },
    { index: 9, codec_type: "subtitle", codec_name: "subrip", tags: { language: "eng" }, disposition: { forced: 1 } },
    { index: 10, codec_type: "subtitle", codec_name: "subrip", tags: { language: "eng", title: "English SDH" } },
    { index: 11, codec_type: "subtitle", codec_name: "subrip", tags: { language: "spa" } },
  ],
};

const OTHER: ProbeResult = {
  format: { duration: "50", format_name: "matroska,webm" },
  streams: [
    { index: 0, codec_type: "audio", codec_name: "ac3", channels: 6, channel_layout: "5.1", tags: { language: "ger" } },
    { index: 1, codec_type: "video", codec_name: "h264", width: 1920, height: 1080, pix_fmt: "yuv420p" },
    { index: 2, codec_type: "audio", codec_name: "dts", profile: "DTS-HD MA", channels: 6, channel_layout: "5.1", tags: { language: "eng" } },
    { index: 3, codec_type: "subtitle", codec_name: "subrip", tags: { language: "ger" } },
  ],
};

const picks = (d: SelectorNodeData, probe = MOVIE) => rankStreams(d, probe.streams).map((s: StreamInfo) => s.index);

describe("selector matching and ranking", () => {
  it("normalizes language codes", () => {
    expect(parseLanguages("en, DEU;fra  spa")).toEqual(["eng", "ger", "fre", "spa"]);
  });

  it("picks the largest video, never the cover image", () => {
    expect(picks(sel("video"))).toEqual([1]);
  });

  it("ranks audio by channels, codec and bitrate, skipping commentary", () => {
    expect(picks(sel("audio"))).toEqual([3, 6, 7, 5, 2]);
    expect(picks(sel("audio", { skipCommentary: false }))).toEqual([3, 6, 7, 4, 5, 2]);
  });

  it("filters by language (with deu = ger) and minimum channels", () => {
    expect(picks(sel("audio", { languages: "de" }))).toEqual([6, 7, 5]);
    expect(picks(sel("audio", { languages: "ger", minChannels: 6 }))).toEqual([6, 7]);
    // languages are a preference order
    expect(picks(sel("audio", { languages: "ger, eng" }))).toEqual([6, 7, 5, 3, 2]);
  });

  it("handles forced and SDH subtitles and the title filter", () => {
    expect(picks(sel("subtitle", { languages: "eng" }))).toEqual([10, 8]);
    expect(picks(sel("subtitle", { languages: "eng", hearingImpaired: "skip" }))).toEqual([8]);
    expect(picks(sel("subtitle", { languages: "eng", forced: "only" }))).toEqual([9]);
    // text subtitles before image ones
    expect(picks(sel("subtitle", { excludeTitle: "sdh" }))).toEqual([11, 8]);
    // bitrate does not count: a commentary track without a title has more data than the dialogue one
    const pgs = (index: number, bps: string): StreamInfo => ({ index, codec_type: "subtitle", codec_name: "hdmv_pgs_subtitle", tags: { language: "eng", "BPS-eng": bps } });
    expect(rankStreams(sel("subtitle", { languages: "eng" }), [pgs(4, "38861"), pgs(17, "92484")]).map((s) => s.index)).toEqual([4, 17]);
  });

  it("prefers the target layout: exact, then more channels (fewest extra), then fewer", () => {
    // like a Blu-ray remux: lossless 7.1.4 and a lossy 5.1 core per language
    const remux: ProbeResult = {
      format: {},
      streams: [
        { index: 1, codec_type: "audio", codec_name: "dts", profile: "DTS-HD MA + DTS:X", channels: 12, channel_layout: "7.1.4", tags: { language: "eng" }, disposition: { default: 1 } },
        { index: 2, codec_type: "audio", codec_name: "dts", profile: "DTS", channels: 6, channel_layout: "5.1(side)", bit_rate: "1536000", tags: { language: "eng" } },
        { index: 3, codec_type: "audio", codec_name: "dts", profile: "DTS-HD MA", channels: 6, channel_layout: "5.1(side)", tags: { language: "deu" } },
        { index: 4, codec_type: "audio", codec_name: "dts", profile: "DTS", channels: 6, channel_layout: "5.1(side)", bit_rate: "1536000", tags: { language: "deu" } },
        { index: 5, codec_type: "audio", codec_name: "aac", channels: 2, tags: { language: "eng" } },
        { index: 6, codec_type: "audio", codec_name: "eac3", channels: 8, channel_layout: "7.1", tags: { language: "eng" } },
      ],
    };
    expect(picks(sel("audio", { languages: "eng", minChannels: 6 }), remux)).toEqual([1, 6, 2]);
    expect(picks(sel("audio", { languages: "eng", minChannels: 6, targetChannels: 6 }), remux)).toEqual([2, 6, 1]);
    expect(picks(sel("audio", { languages: "ger", targetChannels: 6 }), remux)).toEqual([3, 4]);
    // stereo wanted: the stereo track, then the smallest downmix
    expect(picks(sel("audio", { languages: "eng", targetChannels: 2 }), remux)).toEqual([5, 2, 6, 1]);
    // nothing with 8+ channels in German: 5.1 is the best of the rest
    expect(picks(sel("audio", { languages: "ger", targetChannels: 8 }), remux)).toEqual([3, 4]);
  });

  it("rates DTS-HD MA as lossless", () => {
    expect(picks(sel("audio"), OTHER)).toEqual([2, 0]);
  });
});

// ---------------------------------------------------------------- graphs

/** Input → video selector → encoder → Output; audio selector → copy; subtitle selector (optional) → copy. */
function movieGraph(probe: ProbeResult, sub: Partial<SelectorNodeData> = {}) {
  const nodes: GNode[] = [];
  const edges: GEdge[] = [];
  const link = (source: string, sourceHandle: string, target: string, targetHandle: string) =>
    edges.push({ id: `e${edges.length}`, source, sourceHandle, target, targetHandle });
  pushNode(nodes, edges, "in", { ...newInputData("in.mkv"), probe });
  pushNode(nodes, edges, "sv", sel("video"));
  pushNode(nodes, edges, "sa", sel("audio", { languages: "ger", minChannels: 6 }));
  pushNode(nodes, edges, "ss", sel("subtitle", { languages: "ger", ...sub }));
  pushNode(nodes, edges, "venc", encoder("video", "libx265"));
  pushNode(nodes, edges, "aenc", encoder("audio", "aac"));
  pushNode(nodes, edges, "out", newMuxerData("out.mkv"));
  for (const s of ["sv", "sa", "ss"]) link("in", STREAMS_PAD, s, SELECTOR_IN);
  link("sv", SELECTOR_FRAMES, "venc", "in");
  link("sa", SELECTOR_FRAMES, "aenc", "in");
  const mux = nodes.find((n) => n.id === "out")!;
  for (const [src, pad] of [["venc", "out"], ["aenc", "out"], ["ss", SELECTOR_PACKETS]]) {
    const d = mux.data as ReturnType<typeof newMuxerData>;
    link(src, pad, "out", d.slots[d.slots.length - 1].id);
    mux.data = normalizeMuxerSlots(d, "out", edges) ?? d;
  }
  return { nodes, edges } as Graph;
}

describe("resolveSelectors", () => {
  it("rewires to the picked streams and survives a new file", () => {
    const a = serialize(movieGraph(MOVIE)).args.join(" ");
    expect(a).toContain("-map 0:v:1 "); // hevc, not the cover image (0:v:0)
    expect(a).toContain("-map 0:a:4 "); // ger eac3 768k = stream #6
    expect(a).not.toContain("0:s"); // no German subtitles in this file: left out
    const b = serialize(movieGraph(OTHER)).args.join(" ");
    expect(b).toContain("-map 0:v ");
    expect(b).toContain("-map 0:a:0 ");
    expect(b).toContain("-map 0:s -c:s:0 copy");
  });

  it("keeps wire ids and is idempotent", () => {
    const g = movieGraph(MOVIE);
    const r = resolveSelectors(g);
    expect(resolveSelectors(r)).toBe(r);
    expect(r.nodes.some((n) => n.data.kind === "selector")).toBe(false);
    const e = r.edges.find((x) => x.target === "venc" && x.targetHandle === "in")!;
    expect(e).toMatchObject({ id: g.edges.find((x) => x.target === "venc" && x.targetHandle === "in")!.id, source: "in", sourceHandle: "f1" });
  });

  it("leaves out an optional stream with no match, and reports it", () => {
    const g = movieGraph(MOVIE, { languages: "jpn" });
    const r = serialize(g);
    expect(r.args.join(" ")).not.toContain("0:s");
    const d = selectorDiagnostics(g).find((x) => x.nodeId === "ss");
    expect(d?.severity).toBe("info");
  });

  it("drops what only an unmatched selector feeds", () => {
    const g = movieGraph(MOVIE);
    (g.nodes.find((n) => n.id === "sa")!.data as SelectorNodeData).languages = "jpn";
    const r = resolveSelectors(g);
    expect(r.nodes.some((n) => n.id === "aenc")).toBe(false);
    expect(r.edges.some((e) => e.source === "aenc")).toBe(false);
    expect(serialize(g).args.join(" ")).not.toContain("aac");
  });

  it("reports a required selector with no match as an error in validate", () => {
    const g = movieGraph(MOVIE, { languages: "jpn", required: true });
    const ser = serialize(g);
    const diags = validate(g, ser, negotiate(g));
    expect(diags.some((x) => x.nodeId === "ss" && x.severity === "error")).toBe(true);
  });

  it("reports an Input without a probe", () => {
    const g = movieGraph(MOVIE);
    g.nodes = g.nodes.map((n) => (n.id === "in" ? { ...n, data: newInputData("x.mkv") } : n));
    expect(selectorPick(g, "sv").problem).toBe("noprobe");
    expect(selectorDiagnostics(g).find((x) => x.nodeId === "sv")?.severity).toBe("error");
  });

  it("is seen through by slot labels and the letterbox source", () => {
    const g = movieGraph(OTHER);
    const via = slotSource(g, g.edges.find((e) => e.source === "ss")!);
    expect(via).toMatchObject({ node: { id: "in" }, edge: { sourceHandle: "p3" }, selector: "ss" });
    // (letterboxSource follows a node's first wire: drop the encoder's parameters wire)
    const m = movieGraph(MOVIE);
    m.edges = m.edges.filter((e) => e.targetHandle !== "params");
    expect(letterboxSource(m, "venc")?.stream?.index).toBe(1);
    // no match: no node behind the slot
    expect(slotSource(movieGraph(MOVIE), g.edges.find((e) => e.source === "ss")!).node).toBeUndefined();
  });
});

describe("insertSelectors", () => {
  it("routes wired streams through selectors; audio picks the best match of its rules", () => {
    const nodes: GNode[] = [];
    const edges: GEdge[] = [];
    pushNode(nodes, edges, "in", { ...newInputData("in.mkv"), probe: MOVIE });
    pushNode(nodes, edges, "aenc", encoder("audio", "aac"));
    pushNode(nodes, edges, "out", newMuxerData("out.mkv"));
    edges.push({ id: "a", source: "in", sourceHandle: "f7", target: "aenc", targetHandle: "in" });
    const mux = nodes.find((n) => n.id === "out")!;
    for (const [id, src, pad] of [["b", "in", "p4"], ["c", "aenc", "out"]]) {
      const d = mux.data as ReturnType<typeof newMuxerData>;
      edges.push({ id, source: src, sourceHandle: pad, target: "out", targetHandle: d.slots[d.slots.length - 1].id });
      mux.data = normalizeMuxerSlots(d, "out", edges) ?? d;
    }
    const before = serialize({ nodes, edges }).args;
    let k = 0;
    const r = insertSelectors(nodes, edges, "in", (kind) => `${kind}${k++}`);
    expect(r.ids).toHaveLength(2);
    expect(r.edges.filter((e) => e.source === "in").every((e) => e.sourceHandle === STREAMS_PAD)).toBe(true);
    const data = (id: string) => r.nodes.find((n) => n.id === id)!.data as SelectorNodeData;
    // #4 is commentary: wired on purpose, so commentary stays pickable; preferring 5.1 puts it first
    expect(data("selector0")).toMatchObject({ languages: "eng", minChannels: 6, targetChannels: 6, skipCommentary: false, nth: 0 });
    // #7 is the second-best German 5.1 but wired alone: the selector picks the best one, #6 (0:a:4)
    expect(data("selector1")).toMatchObject({ languages: "ger", minChannels: 6, targetChannels: 6, nth: 0 });
    const after = serialize({ nodes: r.nodes, edges: r.edges }).args.join(" ");
    expect(before.join(" ")).toContain("-map 0:a:5");
    expect(after).toContain("-map 0:a:4");
    expect(after).toContain("-map 0:a:2"); // the copied commentary stays
  });

  // like a Blu-ray remux: lossless 7.1.4 and a lossy 5.1 core in English
  const REMUX: ProbeResult = {
    format: { duration: "100", format_name: "matroska,webm" },
    streams: [
      { index: 0, codec_type: "video", codec_name: "hevc", width: 3840, height: 2160 },
      { index: 1, codec_type: "audio", codec_name: "truehd", channels: 12, channel_layout: "7.1.4", tags: { language: "eng" }, disposition: { default: 1 } },
      { index: 2, codec_type: "audio", codec_name: "ac3", channels: 6, channel_layout: "5.1(side)", tags: { language: "eng" } },
      { index: 3, codec_type: "audio", codec_name: "aac", channels: 2, channel_layout: "stereo", tags: { language: "eng" } },
    ],
  };
  const remuxGraph = (pads: string[]) => {
    const nodes: GNode[] = [];
    const edges: GEdge[] = [];
    pushNode(nodes, edges, "in", { ...newInputData("in.mkv"), probe: REMUX });
    pushNode(nodes, edges, "out", newMuxerData("out.mkv"));
    const mux = nodes.find((n) => n.id === "out")!;
    pads.forEach((p, i) => {
      const d = mux.data as ReturnType<typeof newMuxerData>;
      edges.push({ id: `w${i}`, source: "in", sourceHandle: p, target: "out", targetHandle: d.slots[d.slots.length - 1].id });
      mux.data = normalizeMuxerSlots(d, "out", edges) ?? d;
    });
    let k = 0;
    const r = insertSelectors(nodes, edges, "in", (kind) => `${kind}${k++}`);
    const sels = r.nodes.filter((n) => n.data.kind === "selector").map((n) => n.data as SelectorNodeData);
    return { sels, before: serialize({ nodes, edges }).args.join(" "), after: serialize({ nodes: r.nodes, edges: r.edges }).args.join(" ") };
  };

  it("prefers 5.1 for a 5.1+ stream, so an existing 5.1 beats a wired 7.1.4", () => {
    const one = remuxGraph(["p1"]);
    expect(one.sels).toMatchObject([{ languages: "eng", minChannels: 6, targetChannels: 6, nth: 0 }]);
    expect(one.after).toContain("-map 0:a:1"); // #2, the 5.1
    // both wired: each keeps its stream
    const both = remuxGraph(["p1", "p2"]);
    expect(both.sels.map((d) => d.nth)).toEqual([1, 0]);
    expect(both.after).toBe(both.before);
    expect(both.after).toContain("-map 0:a:0 -c:a:0 copy -map 0:a:1 -c:a:1 copy");
    // stereo: prefer stereo, no channel minimum
    expect(remuxGraph(["p3"]).sels).toMatchObject([{ minChannels: 0, targetChannels: 2, nth: 0 }]);
  });
});

describe("for-each groups (a selector that picks several streams)", () => {
  const take = (d: SelectorNodeData, probe = MOVIE) => pickStreams(d, probe.streams).map((s) => s.index);
  const maps = (g: Graph, media: string) => [...serialize(g).args.join(" ").matchAll(new RegExp(String.raw`-map 0:${media}:(\d+)`, "g"))].map((m) => Number(m[1]));
  const setSel = (g: Graph, id: string, patch: Partial<SelectorNodeData>) => {
    const n = g.nodes.find((x) => x.id === id)!;
    n.data = { ...(n.data as SelectorNodeData), ...patch };
    return g;
  };

  it("picks one, the best per language, or all matches", () => {
    expect(take(sel("audio", { languages: "ger, eng", nth: 1 }))).toEqual([7]);
    expect(take(sel("audio", { take: "language", languages: "eng, ger" }))).toEqual([3, 6]);
    expect(take(sel("audio", { take: "language", languages: "ger, eng" }))).toEqual([6, 3]);
    // no languages listed: every language in the order it first appears
    expect(take(sel("audio", { take: "language" }))).toEqual([3, 6]);
    expect(take(sel("subtitle", { take: "language", languages: "eng, spa", hearingImpaired: "skip" }))).toEqual([8, 11]);
    expect(take(sel("subtitle", { take: "all" }))).toEqual([10, 11, 8]);
    expect(take(sel("subtitle", { take: "all", max: 2 }))).toEqual([10, 11]);
    // projects saved before "take" existed pick one stream
    const old = sel("audio");
    delete old.take;
    expect(take(old)).toEqual([3]);
  });

  it("copies every picked subtitle stream into its own slot, in pick order", () => {
    const g = setSel(movieGraph(MOVIE), "ss", { take: "all", languages: "" });
    const mux = g.nodes.find((n) => n.id === "out")!.data as MuxerNodeData;
    const slot = g.edges.find((e) => e.source === "ss")!.targetHandle!;
    mux.slots = mux.slots.map((s) => (s.id === slot ? { ...s, disposition: "default" } : s));
    expect(maps(g, "s")).toEqual([2, 3, 0]); // #10, #11, #8
    const a = serialize(g).args.join(" ");
    expect(a).toContain("-disposition:s:0 default");
    expect(a).toContain("-disposition:s:1 0");
    expect(a).toContain("-disposition:s:2 0");
    const r = resolveSelectors(g);
    const slots = (r.nodes.find((n) => n.id === "out")!.data as MuxerNodeData).slots.map((s) => s.id);
    expect(slots.slice(slots.indexOf(slot), slots.indexOf(slot) + 3)).toEqual([slot, `${slot}~1`, `${slot}~2`]);
    expect(resolveSelectors(r)).toBe(r);
    expect(forEachCopies(g).get("ss")).toBe(3);
  });

  it("repeats an encode chain per stream and shares its parameters node", () => {
    const g = setSel(movieGraph(MOVIE), "sa", { take: "language", languages: "eng, ger", minChannels: 0 });
    expect(maps(g, "a")).toEqual([1, 4]); // #3 eng truehd, #6 ger eac3
    const a = serialize(g).args.join(" ");
    expect(a).toContain("-c:a:0 aac");
    expect(a).toContain("-c:a:1 aac");
    const r = resolveSelectors(g);
    expect(r.nodes.map((n) => n.id)).toContain("aenc~1");
    expect(r.nodes.map((n) => n.id)).not.toContain("aenc.params~1");
    expect(r.edges.find((e) => e.target === "aenc~1" && e.targetHandle === "params")?.source).toBe("aenc.params");
    // the copies' problems land on the drawn nodes
    const diags = validate(g, serialize(g), negotiate(g));
    expect(diags.some((d) => d.nodeId?.includes("~") || d.edgeId?.includes("~"))).toBe(false);
  });

  it("leaves the group out when nothing matches", () => {
    const g = setSel(movieGraph(MOVIE), "sa", { take: "all", languages: "jpn" });
    expect(resolveSelectors(g).nodes.some((n) => n.id.startsWith("aenc"))).toBe(false);
    expect(serialize(g).args.join(" ")).not.toContain("aac");
  });

  it("does not repeat Previews, and reports streams joined from outside and HDR10+", () => {
    const g = setSel(movieGraph(MOVIE), "sa", { take: "all" });
    g.nodes.push({ id: "pv", position: { x: 0, y: 0 }, data: newPreviewData() });
    g.edges.push({ id: "pvw", source: "sa", sourceHandle: SELECTOR_FRAMES, target: "pv", targetHandle: "in" });
    g.edges.push({ id: "join", source: "in", sourceHandle: "f2", target: "aenc", targetHandle: "in2" });
    const grp = forEachGroup(g, "sa");
    expect(grp.nodes.has("pv")).toBe(false);
    expect(grp.outside.map((e) => e.id)).toEqual(["join"]);
    expect(forEachDiagnostics(g)).toMatchObject([{ severity: "error", nodeId: "aenc", edgeId: "join" }]);
    g.nodes.push({ id: "h", position: { x: 0, y: 0 }, data: newHdr10PlusData() });
    g.edges.push({ id: "toh", source: "aenc", sourceHandle: "out", target: "h", targetHandle: "in" });
    expect(forEachDiagnostics(g).some((d) => d.nodeId === "h" && d.severity === "error")).toBe(true);
  });

  it("moves diagnostics from copies to the drawn node", () => {
    const out = drawnDiagnostics([
      { severity: "warning", nodeId: "aenc", message: "A" },
      { severity: "warning", nodeId: "aenc~1", message: "A" },
      { severity: "error", nodeId: "aenc~2", edgeId: "e3~2", message: "B", fix: { label: "x", nodeId: "aenc.params", patch: {} } },
    ]);
    expect(out).toEqual([
      { severity: "warning", nodeId: "aenc", message: "A" },
      { severity: "error", nodeId: "aenc", edgeId: "e3", message: "B (stream 3)", fix: { label: "x", nodeId: "aenc.params", patch: {} } },
    ]);
  });
});
