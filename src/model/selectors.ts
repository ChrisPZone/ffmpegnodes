// Stream Selector nodes: pick one stream of an Input by rule (language, channels, quality),
// so a graph keeps working when the Input file changes. resolveSelectors() rewrites a graph
// so every selector wire comes straight from the Input stream it picked; the rest of the
// app (serializer, negotiation, GPU residency, devices) never sees a selector.
// Pure; no imports from nodes/defs (they import from here).
import type { Diagnostic, GEdge, GNode, Graph, InputNodeData, SelectorNodeData, StreamInfo } from "./types";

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

const triState = (v: SelectorNodeData["forced"], on: boolean) => v === "any" || (v === "only" ? on : !on);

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
    if (!triState(d.forced, flag(s, "forced") || /forced/i.test(titleOf(s)))) return false;
    if (!triState(d.hearingImpaired, flag(s, "hearing_impaired") || /\bsdh\b/i.test(titleOf(s)))) return false;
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
  /** The stream picked, if any. */
  stream?: StreamInfo;
  /** Number of streams that passed the filters. */
  matches: number;
  /** Why nothing was picked. */
  problem?: "unwired" | "noprobe" | "nomatch";
}

/** The Input wired to a selector, and the stream its rules pick from that Input's probe. */
export function selectorPick(g: { nodes: GNode[]; edges: GEdge[] }, selectorId: string): SelectorPick {
  const sel = g.nodes.find((n) => n.id === selectorId);
  const e = g.edges.find((x) => x.target === selectorId && x.targetHandle === SELECTOR_IN);
  const src = e && g.nodes.find((n) => n.id === e.source);
  if (sel?.data.kind !== "selector" || src?.data.kind !== "input") return { matches: 0, problem: "unwired" };
  const input = src as GNode<InputNodeData>;
  const streams = input.data.probe?.streams;
  if (!streams) return { input, matches: 0, problem: "noprobe" };
  const ranked = rankStreams(sel.data, streams);
  const stream = ranked[Math.max(0, Math.round(sel.data.nth || 0))];
  return { input, stream, matches: ranked.length, problem: stream ? undefined : "nomatch" };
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

const RESOLVED = new WeakSet<Graph>();

/**
 * The graph without selector nodes: each selector wire now comes from the Input stream the
 * selector picked (wire ids are kept, so diagnostics still land on the drawn wire). A selector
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
  const edges: GEdge[] = [];
  for (const e of g.edges) {
    if (dead.has(e.source) || dead.has(e.target) || isSelector.has(e.target)) continue;
    if (isSelector.has(e.source)) {
      const to = remap.get(`${e.source}:${e.sourceHandle}`);
      if (to) edges.push({ ...e, source: to.source, sourceHandle: to.handle });
      continue;
    }
    edges.push(e);
  }
  const out = { ...g, nodes: g.nodes.filter((n) => !isSelector.has(n.id) && !dead.has(n.id)), edges } as G;
  RESOLVED.add(out);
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
      const what = pick.matches ? `Only ${pick.matches} matching ${d.media} stream${pick.matches === 1 ? "" : "s"}` : `No ${d.media} stream matches`;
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
