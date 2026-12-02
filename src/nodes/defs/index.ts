// Pad layout for every node kind, plus factories for new node data.
import { describeFormat, formatFromStream } from "../../model/format";
import {
  MEDIA_LETTER,
  type AutoName,
  type EncoderMedia,
  type EncoderNodeData,
  type EncoderParamsNodeData,
  type FilterNodeData,
  type GEdge,
  type GNode,
  type Hdr10PlusNodeData,
  type InputNodeData,
  type Media,
  type MuxerNodeData,
  type NodeData,
  type PadDef,
  type PadType,
  type PreviewNodeData,
  type SelectorNodeData,
  type StreamInfo,
} from "../../model/types";
import { SELECTOR_FRAMES, SELECTOR_IN, SELECTOR_PACKETS, STREAMS_PAD, throughSelector } from "../../model/selectors";
import { DEFAULT_CODEC, getEncoderSchema } from "./encoders";
import { FILTERS_BY_ID, defaultParams } from "./filters";
import { filterDefOf } from "./generic";

export interface NodePads {
  inputs: PadDef[];
  outputs: PadDef[];
}

/** Input pads: "f<index>" = decoded frames, "p<index>" = packets (stream copy). */
/** The pad that carries encoder settings (output of a parameters node, first input of an encoder). */
export const PARAMS_PAD = "params";

export const framesPadId = (streamIndex: number) => `f${streamIndex}`;
export const packetsPadId = (streamIndex: number) => `p${streamIndex}`;

export function parseInputPad(padId: string): { domain: "frames" | "packets"; streamIndex: number } | undefined {
  const m = /^([fp])(\d+)$/.exec(padId);
  if (!m) return undefined;
  return { domain: m[1] === "f" ? "frames" : "packets", streamIndex: Number(m[2]) };
}

const DECODABLE: Media[] = ["video", "audio", "subtitle"];

/** Type-relative index of a stream within its input file (0:v:1 = second video stream). */
export function typeRelativeIndex(streams: StreamInfo[], streamIndex: number): { media: Media; k: number; count: number } | undefined {
  const s = streams.find((x) => x.index === streamIndex);
  if (!s) return undefined;
  const same = streams.filter((x) => x.codec_type === s.codec_type);
  return { media: s.codec_type, k: same.findIndex((x) => x.index === streamIndex), count: same.length };
}

export function streamHint(s: StreamInfo): string {
  const fmt = s.codec_type === "video" || s.codec_type === "audio" ? describeFormat(formatFromStream(s)) : "";
  return [s.codec_name, fmt].filter(Boolean).join(" ");
}

function inputPads(d: InputNodeData): NodePads {
  // always there, also before a probe, so selector wires survive a new file
  const outputs: PadDef[] = [{ id: STREAMS_PAD, label: "streams", hint: "for selectors", type: { domain: "streams", media: "any" } }];
  const streams = d.probe?.streams ?? [];
  for (const s of streams) {
    const media = s.codec_type;
    if (!(media in MEDIA_LETTER)) continue;
    const rel = typeRelativeIndex(streams, s.index)!;
    const name = `${media} ${MEDIA_LETTER[media]}:${rel.k}`;
    const lang = s.tags?.language && s.tags.language !== "und" ? ` [${s.tags.language}]` : "";
    if (DECODABLE.includes(media)) {
      outputs.push({ id: framesPadId(s.index), label: `${name}${lang}`, hint: streamHint(s), type: { domain: "frames", media } });
    }
    outputs.push({ id: packetsPadId(s.index), label: `${name}${lang}`, icon: "packets", hint: streamHint(s) || "copy", type: { domain: "packets", media } });
  }
  return { inputs: [], outputs };
}

export type InputPadGroupId = "packets" | "subtitles" | "other";
export interface InputPadGroup {
  id: InputPadGroupId;
  title: string;
  pads: PadDef[];
}

const GROUP_TITLES: Record<InputPadGroupId, string> = {
  packets: "A/V Packets",
  subtitles: "Subtitles",
  other: "Data & attachments",
};

/** Which collapsible group an Input pad belongs to; undefined = always visible. */
export function inputPadGroup(pad: PadDef): InputPadGroupId | undefined {
  const { domain, media } = pad.type;
  if (domain === "streams") return undefined;
  if (media === "subtitle") return "subtitles";
  if (media === "video" || media === "audio") return domain === "packets" ? "packets" : undefined;
  return "other";
}

/**
 * Splits Input pads into always-visible rows and collapsible groups.
 * Connected pads are always visible (React Flow needs their handles mounted),
 * listed after the video/audio frames rows in stream order. Empty groups are dropped.
 */
export function groupInputPads(pads: PadDef[], connected: Set<string>): { main: PadDef[]; groups: InputPadGroup[] } {
  const base: PadDef[] = [];
  const promoted: PadDef[] = [];
  const buckets: Record<InputPadGroupId, PadDef[]> = { packets: [], subtitles: [], other: [] };
  for (const p of pads) {
    const g = inputPadGroup(p);
    if (!g) base.push(p);
    else if (connected.has(p.id)) promoted.push(p);
    else buckets[g].push(p);
  }
  const groups = (Object.keys(buckets) as InputPadGroupId[])
    .filter((id) => buckets[id].length > 0)
    .map((id) => ({ id, title: GROUP_TITLES[id], pads: buckets[id] }));
  return { main: [...base, ...promoted], groups };
}

export function getPads(node: GNode): NodePads {
  const d = node.data;
  switch (d.kind) {
    case "input":
      return inputPads(d);
    case "filter": {
      const def = filterDefOf(d);
      if (!def) return { inputs: [], outputs: [] };
      return { inputs: def.inputs(d.params), outputs: def.outputs(d.params) };
    }
    case "encparams":
      return { inputs: [], outputs: [{ id: PARAMS_PAD, label: "parameters", type: { domain: "params", media: d.media } }] };
    case "encoder":
      return {
        // parameters on top, then the frames to encode
        inputs: [
          { id: PARAMS_PAD, label: "parameters", type: { domain: "params", media: d.media } },
          { id: "in", label: "frames", type: { domain: "frames", media: d.media } },
        ],
        outputs: [{ id: "out", label: "packets", type: { domain: "packets", media: d.media } }],
      };
    case "muxer":
      return {
        inputs: d.slots.map((s, i) => ({ id: s.id, label: `stream ${i}`, type: { domain: "packets", media: "any" } })),
        outputs: [],
      };
    case "selector": {
      const outputs: PadDef[] = [
        { id: SELECTOR_FRAMES, label: "frames", type: { domain: "frames", media: d.media } },
        { id: SELECTOR_PACKETS, label: "packets", icon: "packets", hint: "copy", type: { domain: "packets", media: d.media } },
      ];
      return { inputs: [{ id: SELECTOR_IN, label: "streams", type: { domain: "streams", media: "any" } }], outputs };
    }
    case "preview":
      return { inputs: [{ id: PREVIEW_PAD, label: "frames", type: { domain: "frames", media: "video" } }], outputs: [] };
    case "hdr10plus":
      return {
        inputs: [
          { id: HDR10PLUS_IN, label: "packets", type: { domain: "packets", media: "video" } },
          { id: HDR10PLUS_FRAMES, label: d.source === "json" ? "frames (unused)" : "frames to analyse", type: { domain: "frames", media: "video" } },
        ],
        outputs: [{ id: HDR10PLUS_OUT, label: "packets", type: { domain: "packets", media: "video" } }],
      };
  }
}

/** The frames pad of a Preview node. */
export const PREVIEW_PAD = "in";

/**
 * The Input stream an HDR10+ node's packets are copied from, or undefined when they come from an
 * encoder. A copy cuts at keyframes (-ss/-t), so its frames are measured from the copy itself.
 */
export function hdr10plusCopySource(g: { nodes: GNode[]; edges: GEdge[] }, nodeId: string): { inputId: string; streamIndex: number } | undefined {
  const e = g.edges.find((x) => x.target === nodeId && x.targetHandle === HDR10PLUS_IN);
  const src = e && throughSelector(g, e.source, e.sourceHandle ?? "");
  if (src?.node.data.kind !== "input") return undefined;
  const p = parseInputPad(src.handle);
  return p?.domain === "packets" ? { inputId: src.node.id, streamIndex: p.streamIndex } : undefined;
}

/** HDR10+ node pads: encoded video in and out, and the frames that are measured. */
export const HDR10PLUS_IN = "in";
export const HDR10PLUS_FRAMES = "frames";
export const HDR10PLUS_OUT = "out";

/**
 * What feeds an Output slot through `e`: the encoder or Input behind it, looking through an
 * HDR10+ node (which passes its packets on).
 */
export function slotSource(g: { nodes: GNode[]; edges: GEdge[] }, e: GEdge): { node?: GNode; edge: GEdge; hdr10plus?: string; selector?: string } {
  const n = g.nodes.find((x) => x.id === e.source);
  if (n?.data.kind === "selector") return { ...selected(g, e), selector: n.id };
  if (n?.data.kind !== "hdr10plus") return { node: n, edge: e };
  const up = g.edges.find((x) => x.target === n.id && x.targetHandle === HDR10PLUS_IN);
  if (!up) return { node: undefined, edge: e, hdr10plus: n.id };
  const upNode = g.nodes.find((x) => x.id === up.source);
  if (upNode?.data.kind === "selector") return { ...selected(g, up), hdr10plus: n.id, selector: upNode.id };
  return { node: upNode, edge: up, hdr10plus: n.id };
}

/** A selector wire seen as a wire from the Input stream it picked (node undefined: no pick). */
function selected(g: { nodes: GNode[]; edges: GEdge[] }, e: GEdge): { node?: GNode; edge: GEdge } {
  const t = throughSelector(g, e.source, e.sourceHandle ?? "");
  return t ? { node: t.node, edge: { ...e, source: t.node.id, sourceHandle: t.handle } } : { node: undefined, edge: e };
}

export function findPad(node: GNode | undefined, padId: string | null | undefined, side: "source" | "target"): PadDef | undefined {
  if (!node || !padId) return undefined;
  const pads = getPads(node);
  return (side === "source" ? pads.outputs : pads.inputs).find((p) => p.id === padId);
}

export function padsCompatible(src: PadType, dst: PadType): boolean {
  if (src.domain !== dst.domain) return false;
  return dst.media === "any" || src.media === "any" || src.media === dst.media;
}

/** Media of a node, used for header colour. */
export function nodeMedia(d: NodeData): Media | undefined {
  if (d.kind === "filter") {
    const m = filterDefOf(d)?.media;
    return m === "av" ? undefined : m;
  }
  if (d.kind === "encoder" || d.kind === "encparams" || d.kind === "selector") return d.media;
  if (d.kind === "preview" || d.kind === "hdr10plus") return "video";
  return undefined;
}

export function nodeTitle(d: NodeData): string {
  switch (d.kind) {
    case "input":
      return "Input";
    case "filter":
      return filterDefOf(d)?.label ?? d.defId;
    case "encoder":
      return `${d.media[0].toUpperCase()}${d.media.slice(1)} Encoder`;
    case "encparams":
      return `${d.media[0].toUpperCase()}${d.media.slice(1)} Encoder Parameters`;
    case "muxer":
      return "Output";
    case "selector":
      return `${d.media[0].toUpperCase()}${d.media.slice(1)} Selector`;
    case "preview":
      return "Preview";
    case "hdr10plus":
      return "HDR10+";
  }
}

// ---------------------------------------------------------------- factories

export function newInputData(path = ""): InputNodeData {
  return { kind: "input", path, options: { ss: "", t: "", hwaccel: "", hwaccel_device: "", gpuFrames: "auto", threads: "", r: "", framerate: "", start_number: "", start_number_range: "", pattern_type: "", loop: "", exr_layer: "" } };
}

export function newFilterData(defId: string): FilterNodeData {
  const def = FILTERS_BY_ID[defId];
  return { kind: "filter", defId, params: def ? defaultParams(def.params) : {} };
}

export function encoderDefaults(codec: string, media: EncoderMedia) {
  return defaultParams(getEncoderSchema(codec, media).params);
}

/** An encoder; its settings come from an encoder parameters node wired to its "params" pad. */
export function newEncoderData(media: EncoderMedia): EncoderNodeData {
  return { kind: "encoder", media };
}

export function newEncoderParamsData(media: EncoderMedia, codec = DEFAULT_CODEC[media]): EncoderParamsNodeData {
  return { kind: "encparams", media, codec, params: encoderDefaults(codec, media), extra: [] };
}

export const DEFAULT_AUTO_NAME: AutoName = { dir: "", prefix: "", suffix: " recode", ext: "" };

/** An Output; without a path it names its file automatically (autoName). */
export function newMuxerData(path = ""): MuxerNodeData {
  return {
    kind: "muxer",
    path,
    ...(path ? {} : { autoName: { ...DEFAULT_AUTO_NAME } }),
    format: "auto",
    faststart: true,
    metadata: [],
    slots: [{ id: "s0", language: "", title: "", disposition: "", tag: "" }],
    nextSlot: 1,
  };
}

/** A Stream Selector with defaults that fit its media. */
export function newSelectorData(media: EncoderMedia): SelectorNodeData {
  return {
    kind: "selector",
    media,
    languages: "",
    minChannels: 0,
    targetChannels: 0,
    skipCommentary: media === "audio",
    excludeTitle: "",
    forced: "skip",
    hearingImpaired: "any",
    take: "one",
    max: 0,
    nth: 0,
    required: media === "video",
  };
}

export function newPreviewData(): PreviewNodeData {
  return { kind: "preview", time: "", auto: true };
}

export function newHdr10PlusData(): Hdr10PlusNodeData {
  return {
    kind: "hdr10plus",
    source: "analyse",
    jsonPath: "",
    analysisWidth: 960,
    crop: "auto",
    cropSamples: 24,
    blackLevel: 10,
    sceneThreshold: 0.04,
    sceneRatio: 3,
    minSceneLen: 8,
    perFrame: false,
    percentiles: "hdr10plus",
    saveJson: false,
  };
}

/**
 * Keep muxer slots tidy: connected slots keep their order, unconnected ones are dropped,
 * and exactly one spare slot is appended. Returns undefined when nothing changed.
 */
export function normalizeMuxerSlots(d: MuxerNodeData, nodeId: string, edges: GEdge[]): MuxerNodeData | undefined {
  const connected = new Set(edges.filter((e) => e.target === nodeId).map((e) => e.targetHandle));
  const kept = d.slots.filter((s) => connected.has(s.id));
  let next = d.nextSlot;
  const slots = [...kept, { id: `s${next++}`, language: "", title: "", disposition: "", tag: "" }];
  const last = d.slots[d.slots.length - 1];
  const unchanged =
    d.slots.length === kept.length + 1 && kept.every((s, i) => s === d.slots[i]) && last && !connected.has(last.id);
  if (unchanged) return undefined;
  return { ...d, slots, nextSlot: next };
}
