// Recode wizard: turns a probed input file and a few choices into a complete, wired graph.
import { ENCODERS } from "../nodes/defs/encoders";
import {
  DEFAULT_AUTO_NAME,
  framesPadId,
  newEncoderData,
  newEncoderParamsData,
  newFilterData,
  newInputData,
  newMuxerData,
  newSelectorData,
  normalizeMuxerSlots,
  packetsPadId,
  PARAMS_PAD,
} from "../nodes/defs";
import type { Capabilities, EncoderMedia, GEdge, GNode, Graph, MuxerNodeData, NodeData, ProbeResult, StreamInfo } from "../model/types";
import { audioSelectorFor, SELECTOR_FRAMES, SELECTOR_IN, SELECTOR_PACKETS, STREAMS_PAD, subtitleSelectorFor } from "../model/selectors";
import { insertSelectors } from "../store/addSelectors";

export const COPY = "copy";

export interface WizardChoices {
  /** `reusable`: the streams go through Stream Selectors, so the graph works with other files. */
  video: { streams: number[]; reusable: boolean; codec: string; gpu: boolean; deinterlace: boolean; letterbox: boolean; denoise: boolean; deband: boolean; scale: boolean };
  audio: { streams: number[]; reusable: boolean; codec: string; downmix: boolean; normalize: boolean; resample: boolean };
  subtitles: { streams: number[]; reusable: boolean };
  output: string;
}

export interface WizardSource {
  path: string;
  probe: ProbeResult;
}

const isCoverArt = (s: StreamInfo) => s.disposition?.attached_pic === 1;
export const videoStreams = (p: ProbeResult) => p.streams.filter((s) => s.codec_type === "video");
export const audioStreams = (p: ProbeResult) => p.streams.filter((s) => s.codec_type === "audio");
export const subtitleStreams = (p: ProbeResult) => p.streams.filter((s) => s.codec_type === "subtitle");

const TEXT_SUBS = new Set(["subrip", "srt", "ass", "ssa", "webvtt", "mov_text", "text"]);
export const isTextSubtitle = (s: StreamInfo) => TEXT_SUBS.has(s.codec_name ?? "");
/** Containers that only take mov_text subtitles: text subtitles are converted, bitmap ones left out. */
export const needsMovText = (output: string) => /\.(mp4|m4v|mov)$/i.test(output.trim());

export const hasNvenc = (caps?: Capabilities) => !!caps?.encoders.some((e) => /_nvenc$/.test(e.name));

/** Encoders offered in the wizard: those of this ffmpeg build (all known ones when caps are missing); only nvenc with GPU on. */
export function codecChoices(media: EncoderMedia, caps: Capabilities | undefined, gpu = false) {
  return ENCODERS.filter(
    (e) => e.media === media && (!caps || caps.encoders.some((c) => c.name === e.codec)) && (!gpu || /_nvenc$/.test(e.codec)),
  ).map((e) => ({ value: e.codec, label: e.label }));
}

export function defaultOutputPath(input: string): string {
  const m = /^(.*[\\/])?([^\\/]*?)(\.[^.\\/]*)?$/.exec(input.trim());
  return `${m?.[1] ?? ""}${m?.[2] || "output"} recode.mkv`;
}

export function defaultChoices(src: WizardSource, caps?: Capabilities): WizardChoices {
  const v = videoStreams(src.probe).find((s) => !isCoverArt(s));
  const a = audioStreams(src.probe)[0];
  const interlaced = !!v && /^(tt|bb|tb|bt)$/.test(v.field_order ?? "");
  const vCodecs = codecChoices("video", caps).map((c) => c.value);
  const aCodecs = codecChoices("audio", caps).map((c) => c.value);
  return {
    video: {
      streams: v ? [v.index] : [],
      reusable: false,
      codec: vCodecs.includes("libx264") ? "libx264" : (vCodecs[0] ?? COPY),
      gpu: false,
      deinterlace: interlaced,
      letterbox: false,
      denoise: false,
      deband: false,
      scale: false,
    },
    audio: { streams: a ? [a.index] : [], reusable: false, codec: aCodecs.includes("aac") ? "aac" : (aCodecs[0] ?? COPY), downmix: false, normalize: false, resample: false },
    subtitles: { streams: subtitleStreams(src.probe).slice(0, 1).map((s) => s.index), reusable: false },
    output: defaultOutputPath(src.path),
  };
}

/** Filters without a CUDA version: with GPU on, frames are copied off the GPU for them and back. */
export const cpuVideoFilters = (v: WizardChoices["video"]) => v.letterbox || v.denoise || v.deband;

/** Filter def ids chained for one stream, left to right. */
export function videoChain(v: WizardChoices["video"]): string[] {
  if (v.codec === COPY) return [];
  const chain: string[] = [];
  if (v.deinterlace) chain.push(v.gpu ? "bwdif_cuda" : "bwdif");
  if (v.letterbox) chain.push("letterbox");
  if (v.denoise) chain.push("hqdn3d");
  if (v.deband) chain.push("deband");
  if (v.scale) chain.push(v.gpu ? "scale_cuda" : "scale");
  return chain;
}

export function audioChain(a: WizardChoices["audio"], channels?: number): string[] {
  if (a.codec === COPY) return [];
  const chain: string[] = [];
  if (a.downmix && (channels === undefined || channels > 2)) chain.push("pan");
  if (a.normalize) chain.push("loudnorm");
  else if (a.resample) chain.push("aresample");
  return chain;
}

// ---------------------------------------------------------------- layout

export const LAYOUT = {
  inputX: 0,
  filterX: 330,
  filterStep: 250,
  /** Gap between the filter column (or the Input when there are no filters) and the parameters column. */
  paramsGap: 330,
  encoderGap: 290,
  outputGap: 290,
  /** With reusable streams the Input moves this far left and the selectors take its place. */
  selectorGap: 300,
  rowH: { video: 190, audio: 170, subtitle: 150 } as Record<EncoderMedia, number>,
  /** Each media group starts with a band for its parameters node, so frames wires pass beneath it. */
  paramsBand: 140,
  inputH: (streams: number) => 90 + 26 * streams,
  outputH: (slots: number) => 70 + 26 * slots,
};

interface Row {
  media: EncoderMedia;
  stream: StreamInfo;
  chain: string[];
  y: number;
}

export function buildRecodeGraph(src: WizardSource, ch: WizardChoices, newId: (kind: string) => string): Graph {
  const nodes: GNode[] = [];
  const edges: GEdge[] = [];
  const add = (data: NodeData, x: number, y: number) => {
    const id = newId(data.kind);
    nodes.push({ id, position: { x, y }, data });
    return id;
  };
  const link = (source: string, sourceHandle: string, target: string, targetHandle: string) =>
    edges.push({ id: `e-${source}.${sourceHandle}-${target}.${targetHandle}`, source, sourceHandle, target, targetHandle });

  const byIndex = new Map(src.probe.streams.map((s) => [s.index, s]));
  const pick = (ids: number[]) => ids.map((i) => byIndex.get(i)).filter((s): s is StreamInfo => !!s);
  const vSel = pick(ch.video.streams);
  const aSel = pick(ch.audio.streams);
  const sAll = pick(ch.subtitles.streams);
  const movText = needsMovText(ch.output);
  const sEnc = movText ? sAll.filter(isTextSubtitle) : [];
  const sCopy = movText ? [] : sAll;
  // reusable audio: one selector that takes the best stream per ticked language, and one chain that is
  // repeated per language; streams without a language or with the same one keep a selector each
  const aGroup = ch.audio.reusable ? audioSelectorFor(aSel, newSelectorData("audio")) : undefined;
  const aRows = aGroup ? aSel.slice(0, 1) : aSel;

  // rows: one per encoded stream, video then audio then subtitles
  const rows: Row[] = [];
  const paramsY = new Map<EncoderMedia, number>();
  let y = 0;
  const addRows = (media: EncoderMedia, streams: StreamInfo[], chain: (s: StreamInfo) => string[]) => {
    if (!streams.length) return;
    paramsY.set(media, y);
    y += LAYOUT.paramsBand;
    for (const stream of streams) {
      rows.push({ media, stream, chain: chain(stream), y });
      y += LAYOUT.rowH[media];
    }
  };
  if (ch.video.codec !== COPY) addRows("video", vSel, () => videoChain(ch.video));
  // reusable audio: another file may have surround audio, so the downmix is always added
  if (ch.audio.codec !== COPY) addRows("audio", aRows, (s) => audioChain(ch.audio, ch.audio.reusable ? undefined : s.channels));
  addRows("subtitle", sEnc, () => []);
  const totalH = Math.max(y, 160);

  const maxChain = Math.max(0, ...rows.map((r) => r.chain.length));
  const filtersEnd = maxChain ? LAYOUT.filterX + (maxChain - 1) * LAYOUT.filterStep : LAYOUT.inputX;
  const paramsX = filtersEnd + LAYOUT.paramsGap;
  const encX = paramsX + LAYOUT.encoderGap;
  const outX = encX + LAYOUT.outputGap;

  // Input, with GPU decoding when asked for
  const input = newInputData(src.path);
  input.probe = src.probe;
  const gpu = ch.video.gpu && ch.video.codec !== COPY && vSel.length > 0;
  if (gpu) input.options = { ...input.options, hwaccel: "cuda", gpuFrames: "auto" };
  const reusable = (s: StreamInfo) =>
    s.codec_type === "video" ? ch.video.reusable : s.codec_type === "audio" ? ch.audio.reusable : s.codec_type === "subtitle" && ch.subtitles.reusable;
  const anyReusable = [...vSel, ...aSel, ...sAll].some(reusable);
  const inId = add(input, LAYOUT.inputX - (anyReusable ? LAYOUT.selectorGap : 0), Math.round(totalH / 2 - LAYOUT.inputH(src.probe.streams.length) / 2));

  // one parameters node per encoded media, in the band above its rows
  const params = new Map<EncoderMedia, string>();
  for (const media of ["video", "audio", "subtitle"] as const) {
    const mine = rows.filter((r) => r.media === media);
    if (!mine.length) continue;
    const codec = media === "video" ? ch.video.codec : media === "audio" ? ch.audio.codec : "mov_text";
    const data = newEncoderParamsData(media, codec);
    if (media === "audio" && ch.audio.normalize) data.params = { ...data.params, ar: "48000" };
    params.set(media, add(data, paramsX, paramsY.get(media)!));
  }

  // muxer; slots are appended in stream order
  const muxId = newId("muxer");
  // the default path is the automatic name; a path typed in the wizard stays fixed
  let mux: MuxerNodeData =
    ch.output.trim() === defaultOutputPath(src.path) ? { ...newMuxerData(), autoName: { ...DEFAULT_AUTO_NAME, ext: "mkv" } } : newMuxerData(ch.output);
  const toMux = (source: string, sourceHandle: string) => {
    link(source, sourceHandle, muxId, mux.slots[mux.slots.length - 1].id);
    mux = normalizeMuxerSlots(mux, muxId, edges) ?? mux;
  };

  const encoded = new Map<number, string>();
  for (const r of rows) {
    let from = inId;
    let pad = framesPadId(r.stream.index);
    r.chain.forEach((defId, k) => {
      const x = LAYOUT.filterX + (maxChain - r.chain.length + k) * LAYOUT.filterStep;
      const f = add(newFilterData(defId), x, r.y);
      link(from, pad, f, "in");
      from = f;
      pad = "out";
    });
    const enc = add(newEncoderData(r.media), encX, r.y);
    link(params.get(r.media)!, PARAMS_PAD, enc, PARAMS_PAD);
    link(from, pad, enc, "in");
    encoded.set(r.stream.index, enc);
  }

  // reusable copied subtitles: one selector that takes all streams like the ticked ones, one slot
  const subsSelector = ch.subtitles.reusable && sCopy.length ? newId("selector") : undefined;
  if (subsSelector) link(inId, STREAMS_PAD, subsSelector, SELECTOR_IN);

  // Output slots: video, audio, subtitles; each either encoded or copied
  const order = [...vSel, ...aRows, ...sEnc, ...(subsSelector ? [] : sCopy)];
  for (const s of order) {
    const enc = encoded.get(s.index);
    if (enc) toMux(enc, "out");
    else toMux(inId, packetsPadId(s.index));
  }
  if (subsSelector) toMux(subsSelector, SELECTOR_PACKETS);
  const slotCount = order.length + (subsSelector ? 1 : 0);
  nodes.push({ id: muxId, position: { x: outX, y: Math.round(totalH / 2 - LAYOUT.outputH(slotCount) / 2) }, data: mux });
  if (!anyReusable) return { nodes, edges };

  // selectors in the Input's old place: next to their encoder row, copied streams below the rows
  const rowY = new Map(rows.map((r) => [r.stream.index, r.y]));
  let below = y;
  const place = (s: StreamInfo) => {
    const at = rowY.get(s.index);
    if (at !== undefined) return { x: LAYOUT.inputX, y: at };
    const p = { x: LAYOUT.inputX, y: below };
    below += LAYOUT.rowH[s.codec_type as EncoderMedia] ?? 150;
    return p;
  };
  let wired = edges;
  if (aGroup) {
    const id = newId("selector");
    const rep = aRows[0];
    nodes.push({ id, position: place(rep), data: aGroup });
    wired = edges.map((e) =>
      e.source !== inId ? e
      : e.sourceHandle === framesPadId(rep.index) ? { ...e, id: `e-${id}.${SELECTOR_FRAMES}-${e.target}.${e.targetHandle}`, source: id, sourceHandle: SELECTOR_FRAMES }
      : e.sourceHandle === packetsPadId(rep.index) ? { ...e, id: `e-${id}.${SELECTOR_PACKETS}-${e.target}.${e.targetHandle}`, source: id, sourceHandle: SELECTOR_PACKETS }
      : e,
    );
    wired.push({ id: `e-${inId}.${STREAMS_PAD}-${id}.${SELECTOR_IN}`, source: inId, sourceHandle: STREAMS_PAD, target: id, targetHandle: SELECTOR_IN });
  }
  const only = (s: StreamInfo) => reusable(s) && !(aGroup && s.codec_type === "audio");
  const r = insertSelectors(nodes, wired, inId, newId, { only, place, moveInput: false });
  if (subsSelector) {
    r.nodes.push({ id: subsSelector, position: { x: LAYOUT.inputX, y: below }, data: subtitleSelectorFor(sCopy, newSelectorData("subtitle")) });
  }
  return { nodes: r.nodes, edges: r.edges };
}
