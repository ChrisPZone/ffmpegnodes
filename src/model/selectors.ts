// Stream Selector nodes: pick one stream of an Input by rule (language, channels, quality),
// so a graph keeps working when the Input file changes. resolveSelectors() rewrites a graph
// so every selector wire comes straight from the Input stream it picked; the rest of the
// app (serializer, negotiation, GPU residency, devices) never sees a selector.
// Pure; no imports from nodes/defs (they import from here).
import type { Diagnostic, GEdge, GNode, Graph, InputNodeData, MuxerNodeData, SelectorNodeData, StreamInfo } from "./types";

/** The Input's pad that offers all its streams to selectors. */
export const STREAMS_PAD = "streams";
/** Selector pads. */
export const SELECTOR_IN = "src";
export const SELECTOR_FRAMES = "frames";
export const SELECTOR_PACKETS = "packets";

// ---------------------------------------------------------------- languages

/** ISO 639-2 bibliographic codes and common two-letter codes, mapped to the code files use most. */
const LANG_ALIAS: Record<string, string> = {
  deu: "ger", fra: "fre", zho: "chi", ces: "cze", nld: "dut", ell: "gre", fas: "per", ron: "rum", slk: "slo",
  sqi: "alb", hye: "arm", eus: "baq", mya: "bur", kat: "geo", isl: "ice", mkd: "mac", mri: "mao", msa: "may",
  bod: "tib", cym: "wel",
  en: "eng", de: "ger", fr: "fre", es: "spa", it: "ita", ja: "jpn", zh: "chi", ko: "kor", ru: "rus", pt: "por",
  nl: "dut", sv: "swe", da: "dan", no: "nor", fi: "fin", pl: "pol", cs: "cze", hu: "hun", tr: "tur", el: "gre",
  ar: "ara", he: "heb", hi: "hin", th: "tha", uk: "ukr", ro: "rum", sk: "slo", hr: "hrv", sr: "srp", bg: "bul",
};

export const normLang = (code: string) => {
  const c = code.trim().toLowerCase();
  return LANG_ALIAS[c] ?? c;
};

/** "eng, ger" → ["eng", "ger"], normalized, in preference order. */
export function parseLanguages(s: string): string[] {
  return s
    .split(/[\s,;]+/)
    .map(normLang)
    .filter(Boolean);
}

const streamLang = (s: StreamInfo) => normLang(s.tags?.language ?? "");

// ---------------------------------------------------------------- matching and ranking

const flag = (s: StreamInfo, k: string) => !!s.disposition?.[k];

/** Bitrate in bit/s: ffprobe's bit_rate, else the Matroska statistics tag. */
export function streamBitrate(s: StreamInfo): number {
  const t = s.tags ?? {};
  const v = Number(s.bit_rate ?? t.BPS ?? t["BPS-eng"] ?? 0);
  return Number.isFinite(v) ? v : 0;
}

/** Rough audio quality tier: lossless > DTS > E-AC-3 > AC-3 > the rest. */
export function audioCodecTier(s: StreamInfo): number {
  const c = s.codec_name ?? "";
  if (c === "truehd" || c === "flac" || c === "alac" || c === "mlp" || c.startsWith("pcm_")) return 4;
  if (c === "dts") return /MA|HD/i.test(s.profile ?? "") ? 4 : 3;
  if (c === "eac3") return 2;
  if (c === "ac3") return 1;
  return 0;
}

const TEXT_SUBS = new Set(["subrip", "srt", "ass", "ssa", "mov_text", "webvtt", "text"]);

const titleOf = (s: StreamInfo) => s.tags?.title ?? s.tags?.TITLE ?? "";

function titleRegex(src: string): RegExp | undefined {
  if (!src.trim()) return undefined;
  try {
    return new RegExp(src, "i");
  } catch {
    return undefined;
  }
}

/** Forced subtitles: by disposition or "forced" in the title. */
export const isForcedSub = (s: StreamInfo) => flag(s, "forced") || /forced/i.test(titleOf(s));
/** Subtitles for the deaf and hard of hearing: by disposition or "SDH" in the title. */
export const isSdhSub = (s: StreamInfo) => flag(s, "hearing_impaired") || /\bsdh\b/i.test(titleOf(s));

const triState =(v: SelectorNodeData["forced"], on: boolean) => v === "any" || (v === "only" ? on : !on);

/** Does a stream pass the selector's filters? */
export function streamMatches(d: SelectorNodeData, s: StreamInfo): boolean {
  if (s.codec_type !== d.media) return false;
  if (d.media === "video" && flag(s, "attached_pic")) return false;
  const langs = parseLanguages(d.languages);
  if (langs.length && !langs.includes(streamLang(s))) return false;
  if (d.media === "audio" && d.minChannels > 0 && (s.channels ?? 0) < d.minChannels) return false;
  if (d.skipCommentary && (flag(s, "comment") || flag(s, "visual_impaired") || /commentary/i.test(titleOf(s)))) return false;
  const re = titleRegex(d.excludeTitle);
  if (re && re.test(titleOf(s))) return false;
  if (d.media === "subtitle") {
    if (!triState(d.forced, isForcedSub(s))) return false;
    if (!triState(d.hearingImpaired, isSdhSub(s))) return false;
  }
  return true;
}

/** "5.1" for 6 channels, "stereo" for 2, … ("12 ch" for counts without a common name). */
export function channelsName(n: number): string {
  return ({ 1: "mono", 2: "stereo", 3: "2.1", 6: "5.1", 8: "7.1", 10: "5.1.4", 12: "7.1.4" } as Record<number, string>)[n] ?? `${n} ch`;
}

/** Two sort keys for a stream's channel count (higher wins); see SelectorNodeData.targetChannels. */
export function channelKeys(channels: number, target: number): [number, number] {
  if (!target) return [channels, 0];
  if (channels === target) return [2, 0];
  return channels > target ? [1, target - channels] : [0, channels];
}

/** Sort keys, best first; compared left to right, higher wins. */
function rankKeys(d: SelectorNodeData, s: StreamInfo): number[] {
  const langs = parseLanguages(d.languages);
  const li = langs.indexOf(streamLang(s));
  const langKey = langs.length ? -(li < 0 ? langs.length : li) : 0;
  const def = flag(s, "default") ? 1 : 0;
  switch (d.media) {
    case "video":
      return [langKey, (s.width ?? 0) * (s.height ?? 0), streamBitrate(s), def];
    case "audio":
      return [langKey, ...channelKeys(s.channels ?? 0, d.targetChannels || 0), audioCodecTier(s), streamBitrate(s), def];
    case "subtitle":
      // no bitrate: more subtitle data usually means SDH or commentary, not better subtitles
      return [langKey, def, TEXT_SUBS.has(s.codec_name ?? "") ? 1 : 0];
  }
}

/** Matching streams, best first; ties keep the file's stream order. */
export function rankStreams(d: SelectorNodeData, streams: StreamInfo[]): StreamInfo[] {
  const keyed = streams.filter((s) => streamMatches(d, s)).map((s, i) => ({ s, i, k: rankKeys(d, s) }));
  keyed.sort((a, b) => {
    for (let j = 0; j < a.k.length; j++) if (a.k[j] !== b.k[j]) return b.k[j] - a.k[j];
    return a.i - b.i;
  });
  return keyed.map((x) => x.s);
}

// ---------------------------------------------------------------- resolution

export interface SelectorPick {
  input?: GNode<InputNodeData>;
  /** The stream picked, if any (the first one when it picks several). */
  stream?: StreamInfo;
  /** Every stream picked, in output order (see SelectorNodeData.take). */
  picks: StreamInfo[];
  /** Number of streams that passed the filters. */
  matches: number;
  /** Why nothing was picked. */
  problem?: "unwired" | "noprobe" | "nomatch";
}

/** Does this selector pick (possibly) several streams? */
export const takesSeveral = (d: SelectorNodeData) => (d.take ?? "one") !== "one";

/** The streams a selector's rules pick from a probe, in output order. */
export function pickStreams(d: SelectorNodeData, streams: StreamInfo[]): StreamInfo[] {
  const ranked = rankStreams(d, streams);
  const take = d.take ?? "one";
  if (take === "one") {
    const s = ranked[Math.max(0, Math.round(d.nth || 0))];
    return s ? [s] : [];
  }
  const max = d.max && d.max > 0 ? Math.round(d.max) : Infinity;
  if (take === "all") return ranked.slice(0, max);
  // best per language: the listed order, else the order languages first appear in the file
  const listed = parseLanguages(d.languages);
  const langs = listed.length ? listed : [...new Set(streams.filter((s) => streamMatches(d, s)).map(streamLang))];
  return langs.flatMap((l) => ranked.find((s) => streamLang(s) === l) ?? []).slice(0, max);
}

/** The Input wired to a selector, and the streams its rules pick from that Input's probe. */
export function selectorPick(g: { nodes: GNode[]; edges: GEdge[] }, selectorId: string): SelectorPick {
  const sel = g.nodes.find((n) => n.id === selectorId);
  const e = g.edges.find((x) => x.target === selectorId && x.targetHandle === SELECTOR_IN);
  const src = e && g.nodes.find((n) => n.id === e.source);
  if (sel?.data.kind !== "selector" || src?.data.kind !== "input") return { picks: [], matches: 0, problem: "unwired" };
  const input = src as GNode<InputNodeData>;
  const streams = input.data.probe?.streams;
  if (!streams) return { input, picks: [], matches: 0, problem: "noprobe" };
  const picks = pickStreams(sel.data, streams);
  const matches = streams.filter((s) => streamMatches(sel.data as SelectorNodeData, s)).length;
  return { input, stream: picks[0], picks, matches, problem: picks.length ? undefined : "nomatch" };
}

/** One line for the node face and Inspector: "#1 eng truehd 7.1". */
export function describePick(s: StreamInfo): string {
  const lang = s.tags?.language && s.tags.language !== "und" ? s.tags.language : "";
  const detail =
    s.codec_type === "video"
      ? s.width && s.height ? `${s.width}×${s.height}` : ""
      : s.codec_type === "audio"
        ? s.channel_layout ?? (s.channels ? `${s.channels} ch` : "")
        : flag(s, "forced") ? "forced" : "";
  return [`#${s.index}`, lang, s.codec_name, detail].filter(Boolean).join(" ");
}

/**
 * Where a source pad really comes from: an Input pad stays as it is, a selector pad becomes the
 * picked Input stream's pad (`f<n>` / `p<n>`). Undefined for a selector that picked nothing.
 */
export function throughSelector(
  g: { nodes: GNode[]; edges: GEdge[] },
  sourceId: string,
  sourceHandle: string,
): { node: GNode; handle: string } | undefined {
  const n = g.nodes.find((x) => x.id === sourceId);
  if (!n) return undefined;
  if (n.data.kind !== "selector") return { node: n, handle: sourceHandle };
  const pick = selectorPick(g, n.id);
  if (!pick.input || !pick.stream) return undefined;
  const prefix = sourceHandle === SELECTOR_FRAMES ? "f" : sourceHandle === SELECTOR_PACKETS ? "p" : undefined;
  return prefix ? { node: pick.input, handle: `${prefix}${pick.stream.index}` } : undefined;
}

/**
 * Selectors that picked nothing, plus every node whose stream inputs all come from them
 * (directly or not). Outputs are never included: they only lose those slots.
 */
export function unpickedNodes(g: { nodes: GNode[]; edges: GEdge[] }): Set<string> {
  const dead = new Set<string>();
  for (const n of g.nodes) {
    if (n.data.kind !== "selector") continue;
    const pick = selectorPick(g, n.id);
    if (!pick.input || !pick.stream) dead.add(n.id);
  }
  if (!dead.size) return dead;
  const isData = (e: GEdge) => e.targetHandle !== "params";
  for (let changed = true; changed; ) {
    changed = false;
    for (const n of g.nodes) {
      if (dead.has(n.id) || n.data.kind === "muxer" || n.data.kind === "selector") continue;
      const ins = g.edges.filter((e) => e.target === n.id && isData(e));
      if (ins.length && ins.every((e) => dead.has(e.source))) {
        dead.add(n.id);
        changed = true;
      }
    }
  }
  // parameters nodes used only by those encoders
  for (const n of g.nodes) {
    if (n.data.kind !== "encparams") continue;
    const outs = g.edges.filter((e) => e.source === n.id);
    if (outs.length && outs.every((e) => dead.has(e.target))) dead.add(n.id);
  }
  return dead;
}

// ---------------------------------------------------------------- for-each groups

/** Ids of repeated nodes, wires and Output slots are `<drawn id>~<k>` (k ≥ 1); ids never contain "~". */
export const COPY_SEP = "~";

/** The drawn node / wire / slot id behind a copy's id. */
export function drawnId(id: string): string {
  const i = id.indexOf(COPY_SEP);
  return i < 0 ? id : id.slice(0, i);
}

/** Which copy an id belongs to: 0 for drawn ids. */
export function copyIndex(id: string): number {
  const i = id.indexOf(COPY_SEP);
  return i < 0 ? 0 : Number(id.slice(i + 1)) || 0;
}

export interface ForEachGroup {
  /** Nodes repeated per picked stream (never Outputs, Previews or parameters nodes). */
  nodes: Set<string>;
  /** Wires repeated with them: from the selector, inside the group, and into Outputs. */
  edges: Set<string>;
  /** Parameters wires into group encoders: repeated, but the parameters node is shared. */
  params: Set<string>;
  /** Wires from outside into a group node: a for-each chain can't join another stream. */
  outside: GEdge[];
}

const PARAMS_HANDLE = "params";

/** What a multi-pick selector feeds, up to the Outputs: the part repeated per picked stream. */
export function forEachGroup(g: { nodes: GNode[]; edges: GEdge[] }, selectorId: string): ForEachGroup {
  const kind = new Map(g.nodes.map((n) => [n.id, n.data.kind]));
  const group: ForEachGroup = { nodes: new Set(), edges: new Set(), params: new Set(), outside: [] };
  const from = new Set([selectorId]);
  for (const queue = [selectorId]; queue.length; ) {
    const id = queue.shift()!;
    for (const e of g.edges) {
      if (e.source !== id) continue;
      const k = kind.get(e.target);
      if (k === "preview" || k === undefined) continue;
      group.edges.add(e.id);
      if (k === "muxer" || group.nodes.has(e.target)) continue;
      group.nodes.add(e.target);
      from.add(e.target);
      queue.push(e.target);
    }
  }
  for (const e of g.edges) {
    if (!group.nodes.has(e.target) || from.has(e.source)) continue;
    if (e.targetHandle === PARAMS_HANDLE) group.params.add(e.id);
    else group.outside.push(e);
  }
  return group;
}

/** How many copies each drawn node or wire of a for-each group has (only groups with 2+ picks). */
export function forEachCopies(g: { nodes: GNode[]; edges: GEdge[] }): Map<string, number> {
  const out = new Map<string, number>();
  for (const n of g.nodes) {
    if (n.data.kind !== "selector" || !takesSeveral(n.data)) continue;
    const count = selectorPick(g, n.id).picks.length;
    if (count < 2) continue;
    out.set(n.id, count);
    const grp = forEachGroup(g, n.id);
    for (const id of [...grp.nodes, ...grp.edges]) out.set(id, count);
  }
  return out;
}

/** "default" only stays on the first copy of a stream. */
function withoutDefault(disposition: string): string {
  if (!disposition.split("+").includes("default")) return disposition;
  return disposition.split("+").filter((x) => x !== "default").join("+") || "0";
}

/**
 * Repeats every multi-pick selector's group once per extra picked stream. Copy k's wires from the
 * selector come straight from the Input pad of pick k; copy 0 keeps the drawn ids and is resolved
 * like a single-pick selector. Each Output slot the group feeds gets copy slots right after it.
 */
function expandForEach<G extends Graph>(g: G): G {
  let nodes = g.nodes;
  let edges = g.edges;
  for (const sel of g.nodes) {
    if (sel.data.kind !== "selector" || !takesSeveral(sel.data)) continue;
    const pick = selectorPick(g, sel.id);
    if (!pick.input || pick.picks.length < 2) continue;
    const grp = forEachGroup(g, sel.id);
    const copyId = (id: string, k: number) => `${id}${COPY_SEP}${k}`;
    const extraNodes: GNode[] = [];
    const extraEdges: GEdge[] = [];
    const slotCopies = new Map<string, Map<string, number>>(); // Output → slot → number of copies
    for (let k = 1; k < pick.picks.length; k++) {
      const stream = pick.picks[k];
      for (const n of g.nodes) if (grp.nodes.has(n.id)) extraNodes.push({ ...n, id: copyId(n.id, k) });
      for (const e of g.edges) {
        if (grp.params.has(e.id)) {
          extraEdges.push({ ...e, id: copyId(e.id, k), target: copyId(e.target, k) });
          continue;
        }
        if (!grp.edges.has(e.id)) continue;
        const c: GEdge = { ...e, id: copyId(e.id, k) };
        if (e.source === sel.id) {
          const prefix = e.sourceHandle === SELECTOR_FRAMES ? "f" : e.sourceHandle === SELECTOR_PACKETS ? "p" : undefined;
          if (!prefix) continue;
          c.source = pick.input.id;
          c.sourceHandle = `${prefix}${stream.index}`;
        } else c.source = copyId(e.source, k);
        if (grp.nodes.has(e.target)) c.target = copyId(e.target, k);
        else {
          c.targetHandle = copyId(e.targetHandle ?? "", k);
          const slots = slotCopies.get(e.target) ?? new Map<string, number>();
          slots.set(e.targetHandle ?? "", pick.picks.length - 1);
          slotCopies.set(e.target, slots);
        }
        extraEdges.push(c);
      }
    }
    nodes = [...nodes, ...extraNodes].map((n) => {
      const slots = slotCopies.get(n.id);
      if (!slots || n.data.kind !== "muxer") return n;
      const d = n.data as MuxerNodeData;
      const out = d.slots.flatMap((slot) => [
        slot,
        ...Array.from({ length: slots.get(slot.id) ?? 0 }, (_, i) => ({ ...slot, id: copyId(slot.id, i + 1), disposition: withoutDefault(slot.disposition) })),
      ]);
      return { ...n, data: { ...d, slots: out } };
    });
    edges = [...edges, ...extraEdges];
  }
  return nodes === g.nodes ? g : ({ ...g, nodes, edges } as G);
}

const RESOLVED = new WeakSet<Graph>();

/**
 * The graph without selector nodes: each selector wire now comes from the Input stream the
 * selector picked (wire ids are kept, so diagnostics still land on the drawn wire). A selector
 * that picks several streams first repeats what it feeds per stream (expandForEach). A selector
 * that picked nothing takes out what only it feeds; Outputs lose those slots. Idempotent.
 */
export function resolveSelectors<G extends Graph>(g: G): G {
  if (RESOLVED.has(g)) return g;
  const selectors = g.nodes.filter((n) => n.data.kind === "selector");
  if (!selectors.length) {
    RESOLVED.add(g);
    return g;
  }
  const remap = new Map<string, { source: string; handle: string }>();
  for (const s of selectors) {
    const pick = selectorPick(g, s.id);
    if (pick.input && pick.stream) {
      remap.set(`${s.id}:${SELECTOR_FRAMES}`, { source: pick.input.id, handle: `f${pick.stream.index}` });
      remap.set(`${s.id}:${SELECTOR_PACKETS}`, { source: pick.input.id, handle: `p${pick.stream.index}` });
    }
  }
  const dead = unpickedNodes(g);
  const isSelector = new Set(selectors.map((s) => s.id));
  const x = expandForEach(g);
  const edges: GEdge[] = [];
  for (const e of x.edges) {
    if (dead.has(e.source) || dead.has(e.target) || isSelector.has(e.target)) continue;
    if (isSelector.has(e.source)) {
      const to = remap.get(`${e.source}:${e.sourceHandle}`);
      if (to) edges.push({ ...e, source: to.source, sourceHandle: to.handle });
      continue;
    }
    edges.push(e);
  }
  const out = { ...x, nodes: x.nodes.filter((n) => !isSelector.has(n.id) && !dead.has(n.id)), edges } as G;
  RESOLVED.add(out);
  return out;
}

/** Problems of for-each groups: a chain that joins a stream from outside, or holds an HDR10+ node. */
export function forEachDiagnostics(g: { nodes: GNode[]; edges: GEdge[] }): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (const sel of g.nodes) {
    if (sel.data.kind !== "selector" || !takesSeveral(sel.data)) continue;
    const grp = forEachGroup(g, sel.id);
    for (const e of grp.outside) {
      out.push({ severity: "error", nodeId: e.target, edgeId: e.id, message: "This node is repeated for every stream the selector picks; it can't also take a stream from outside." });
    }
    for (const id of grp.nodes) {
      if (g.nodes.find((n) => n.id === id)?.data.kind === "hdr10plus") {
        out.push({ severity: "error", nodeId: id, message: "HDR10+ is not supported after a selector that picks several streams." });
      }
    }
  }
  return out;
}

/**
 * Diagnostics on repeated nodes and wires, moved to the drawn ones: a problem every copy has shows
 * once; one only a copy has says which stream.
 */
export function drawnDiagnostics(ds: Diagnostic[]): Diagnostic[] {
  const isCopy = (d: Diagnostic) => copyIndex(d.nodeId ?? "") > 0 || copyIndex(d.edgeId ?? "") > 0;
  const key = (d: Diagnostic) => `${d.severity}|${d.nodeId ? drawnId(d.nodeId) : ""}|${d.message}`;
  const seen = new Set(ds.filter((d) => !isCopy(d)).map(key));
  const out: Diagnostic[] = [];
  for (const d of ds) {
    if (!isCopy(d)) {
      out.push(d);
      continue;
    }
    const k = key(d);
    if (seen.has(k)) continue;
    seen.add(k);
    const n = Math.max(copyIndex(d.nodeId ?? ""), copyIndex(d.edgeId ?? ""));
    out.push({
      ...d,
      ...(d.nodeId ? { nodeId: drawnId(d.nodeId) } : {}),
      ...(d.edgeId ? { edgeId: drawnId(d.edgeId) } : {}),
      ...(d.fix ? { fix: { ...d.fix, nodeId: drawnId(d.fix.nodeId) } } : {}),
      message: `${d.message} (stream ${n + 1})`,
    });
  }
  return out;
}

/** Problems of the selectors in a graph (validate adds them). */
export function selectorDiagnostics(g: Graph): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (const n of g.nodes) {
    if (n.data.kind !== "selector") continue;
    const used = g.edges.some((e) => e.source === n.id);
    const pick = selectorPick(g, n.id);
    const d = n.data;
    if (pick.problem === "unwired") {
      if (used) out.push({ severity: "error", nodeId: n.id, message: "Connect the Input's \"streams\" pad." });
      continue;
    }
    if (pick.problem === "noprobe") {
      out.push({ severity: d.required ? "error" : "warning", nodeId: n.id, message: "The Input has not been probed: pick a file." });
      continue;
    }
    if (pick.problem === "nomatch") {
      const what = pick.matches && !takesSeveral(d) ? `Only ${pick.matches} matching ${d.media} stream${pick.matches === 1 ? "" : "s"}` : `No ${d.media} stream matches`;
      out.push(
        d.required
          ? { severity: "error", nodeId: n.id, message: `${what}.` }
          : { severity: "info", nodeId: n.id, message: `${what}: this stream is left out.` },
      );
    }
    if (titleRegex(d.excludeTitle) === undefined && d.excludeTitle.trim()) {
      out.push({ severity: "warning", nodeId: n.id, message: "\"Skip titles\" is not a valid regular expression; it is ignored." });
    }
  }
  return out;
}

/**
 * One selector that picks every subtitle stream like these (the wizard's Reusable subtitles):
 * their languages, and forced / SDH streams only when some of them are.
 */
export function subtitleSelectorFor(streams: StreamInfo[], base: SelectorNodeData): SelectorNodeData {
  const langs = streams.map(streamLang);
  const tri = (on: (s: StreamInfo) => boolean): SelectorNodeData["forced"] => (streams.every(on) ? "only" : streams.some(on) ? "any" : "skip");
  return {
    ...base,
    take: "all",
    languages: langs.some((l) => !l || l === "und") ? "" : [...new Set(langs)].join(", "),
    forced: tri(isForcedSub),
    hearingImpaired: tri(isSdhSub),
  };
}

/**
 * The wizard's reusable audio: one selector that takes the best stream per language of the ticked ones.
 * Undefined when a ticked stream has no language or two share one (best per language would take other
 * languages or drop a stream).
 */
export function audioSelectorFor(streams: StreamInfo[], base: SelectorNodeData): SelectorNodeData | undefined {
  const langs = streams.map(streamLang);
  if (!streams.length || langs.some((l) => !l || l === "und") || new Set(langs).size < langs.length) return undefined;
  const ch = streams.map((s) => s.channels ?? 0);
  return {
    ...base,
    take: "language",
    languages: langs.join(", "),
    minChannels: ch.every((c) => c >= 6) ? 6 : 0,
    targetChannels: ch.some((c) => c >= 6) ? 6 : Math.max(0, ...ch),
    skipCommentary: base.skipCommentary && !streams.some((s) => flag(s, "comment") || flag(s, "visual_impaired") || /commentary/i.test(titleOf(s))),
  };
}

/** Rules for a selector that stands in for a given stream ("Use selectors", the wizard's Reusable option). */
export function selectorFor(s: StreamInfo, base: SelectorNodeData): SelectorNodeData {
  const lang = s.tags?.language && s.tags.language !== "und" ? normLang(s.tags.language) : "";
  return {
    ...base,
    languages: lang,
    minChannels: s.codec_type === "audio" && (s.channels ?? 0) >= 6 ? 6 : 0,
    // prefer the layout the Min. channels rule asks for (5.1 for 5.1, 7.1, 7.1.4 …), so an existing 5.1 wins
    targetChannels: s.codec_type === "audio" ? ((s.channels ?? 0) >= 6 ? 6 : (s.channels ?? 0)) : 0,
    // a commentary stream that is wired on purpose stays pickable
    skipCommentary: base.skipCommentary && !(flag(s, "comment") || flag(s, "visual_impaired") || /commentary/i.test(titleOf(s))),
    forced: s.codec_type === "subtitle" && flag(s, "forced") ? "only" : base.forced,
  };
}
