// HDR10+ nodes → the commands of the extra job steps. Pure, like the serializer.
//
// A job with HDR10+ streams runs, per HDR10+ node, an analysis (Rust reads the frames of
// `analysisCommand` as y4m and writes the JSON), next to the normal encode, which writes
// Outputs with HDR10+ streams to a temp file. Then per such Output: each HDR10+ stream is
// copied into a video-only MP4 (`extractArgs`), Rust puts the metadata into its samples
// (timestamps stay as they are), and `remuxArgs` writes the final file from the temp file
// with those streams replaced.
import type { GEdge, GNode, Graph, Hdr10PlusNodeData, InputNodeData, MuxerNodeData } from "../model/types";
import { HDR10PLUS_FRAMES, hdr10plusCopySource, newEncoderData, newEncoderParamsData, newFilterData, newInputData, newMuxerData, PARAMS_PAD } from "../nodes/defs";
import { negotiate } from "../validation/negotiate";
import { isMp4Family, needsExplicitFormat, resolveFormat } from "../validation/compat";
import { sinklessGraph } from "./preview";
import { parseTime, serialize, type SerializeResult } from "./index";

export interface Crop {
  w: number;
  h: number;
  x: number;
  y: number;
}

/** "1920:800:0:140" → crop; undefined when it is not four whole numbers. */
export function parseCrop(s: string): Crop | undefined {
  const m = /^\s*(\d+)\s*:\s*(\d+)\s*:\s*(\d+)\s*:\s*(\d+)\s*$/.exec(s);
  if (!m) return undefined;
  const [w, h, x, y] = m.slice(1).map(Number);
  return w > 0 && h > 0 ? { w, h, x, y } : undefined;
}

export interface MeasureCommand {
  /** ffmpeg arguments (without the program); empty when `error` is set. */
  args: string[];
  error?: string;
  /** Length of what is measured in seconds, when known. */
  durationSec?: number;
  /** Frame rate on the frames pad, when known. */
  fps?: number;
}

const ENC = "__hdr10plus.enc";
const PARAMS = "__hdr10plus.params";
const MUX = "__hdr10plus.mux";
const CROP = "__hdr10plus.crop";
const SCALE = "__hdr10plus.scale";

interface MeasureOpts {
  /** Seconds to seek further into every Input (crop samples). */
  offset?: number;
  crop?: Crop;
  /** Scale down to at most this width. */
  width?: number;
  pix: "yuv444p10le" | "yuv420p10le";
  /** Stop after this many frames. */
  frames?: number;
  /** "passthrough" for a stream copy: every decoded frame, also ones with the same timestamp. */
  fpsMode?: "vfr" | "passthrough";
}

/**
 * The frames an HDR10+ node measures, as 10-bit y4m on stdout: what its "frames" pad gets, or
 * for a stream copy the decoded copied Input stream (used for the black-bar samples). Built like
 * a Preview: the graph without its sinks plus a y4m pipe Output, through the normal serializer,
 * so input options, filters and GPU→CPU transfers come out as in the real command.
 */
function measureCommand(g: Graph, nodeId: string, o: MeasureOpts): MeasureCommand {
  const node = g.nodes.find((n) => n.id === nodeId);
  if (node?.data.kind !== "hdr10plus") return { args: [], error: "Not an HDR10+ node." };
  const copy = hdr10plusCopySource(g, nodeId);
  const feed = g.edges.find((e) => e.target === nodeId && e.targetHandle === HDR10PLUS_FRAMES);
  if (!copy && !feed) return { args: [], error: "Connect the frames to analyse (normally the encoder's input)." };
  const branch = sinklessGraph(g, o.offset ?? 0);
  if ("error" in branch) return { args: [], error: branch.error };
  const src = copy ? { node: copy.inputId, pad: `f${copy.streamIndex}` } : { node: feed!.source, pad: feed!.sourceHandle ?? "" };
  return measureFrom(branch, src, o);
}

/** `g` (without sinks) plus [crop →] [scale →] a 10-bit y4m pipe Output on the pad `from`. */
function measureFrom(g: Graph, from: { node: string; pad: string }, o: MeasureOpts): MeasureCommand {
  const { graph, fps } = withMeasureBranch(g, from, o);
  const ser = serialize(graph);
  const err = ser.diagnostics.find((d) => d.severity === "error");
  if (err) return { args: [], error: err.message };
  const args = measureOutputArgs(ser.args, o);
  if (!args) return { args: [], error: "Could not build the analysis command." };
  return { args: ["-v", "error", "-nostdin", "-hide_banner", ...args], durationSec: ser.durationSec, fps };
}

/**
 * The options of the y4m Output, put in front of its `pipe:1` (the last argument).
 * y4m would default to -fps_mode cfr, which duplicates frames whose timestamps are off its grid
 * (e.g. after -ss); the mkv/mp4/mov/ts Outputs pass frames as vfr. 10-bit y4m is not "official".
 */
function measureOutputArgs(serArgs: string[], o: MeasureOpts): string[] | undefined {
  if (serArgs[serArgs.length - 1] !== "pipe:1") return undefined;
  const args = [...serArgs];
  args.splice(args.length - 1, 0, ...(o.frames ? ["-frames:v", String(o.frames)] : []), "-fps_mode", o.fpsMode ?? "vfr", "-strict", "-1");
  return args;
}

/** `g` plus [crop →] [scale →] a wrapped_avframe encoder → y4m Output on `pipe:1`, fed from `from`; it comes last. */
function withMeasureBranch(g: Graph, from: { node: string; pad: string }, o: MeasureOpts): { graph: Graph; fps?: number } {
  const nodes: GNode[] = [...g.nodes];
  const edges: GEdge[] = [...g.edges];
  const at = { x: 0, y: 0 };

  let src = from;
  const fmt = negotiate({ nodes, edges }).padFormat(src.node, src.pad);
  const video = fmt?.media === "video" ? fmt : undefined;
  if (o.crop) {
    const data = newFilterData("crop");
    data.params = { ...data.params, w: String(o.crop.w), h: String(o.crop.h), x: String(o.crop.x), y: String(o.crop.y) };
    nodes.push({ id: CROP, position: at, data });
    edges.push({ id: `${CROP}<`, source: src.node, sourceHandle: src.pad, target: CROP, targetHandle: "in" });
    src = { node: CROP, pad: "out" };
  }
  if (o.width) {
    const inW = o.crop?.w ?? video?.width;
    const w = Math.max(2, Math.min(o.width, inW ?? o.width));
    const data = newFilterData("scale");
    data.params = { ...data.params, w: String(w - (w % 2)), h: "-2", flags: "area" };
    nodes.push({ id: SCALE, position: at, data });
    edges.push({ id: `${SCALE}<`, source: src.node, sourceHandle: src.pad, target: SCALE, targetHandle: "in" });
    src = { node: SCALE, pad: "out" };
  }

  const params = newEncoderParamsData("video", "wrapped_avframe");
  params.params = { ...params.params, pix_fmt: o.pix };
  const mux: MuxerNodeData = { ...newMuxerData("pipe:1"), format: "yuv4mpegpipe", faststart: false };
  nodes.push(
    { id: PARAMS, position: at, data: params },
    { id: ENC, position: at, data: newEncoderData("video") },
    { id: MUX, position: at, data: mux },
  );
  edges.push(
    { id: `${PARAMS}>`, source: PARAMS, sourceHandle: PARAMS_PAD, target: ENC, targetHandle: PARAMS_PAD },
    { id: `${ENC}<`, source: src.node, sourceHandle: src.pad, target: ENC, targetHandle: "in" },
    { id: `${ENC}>`, source: ENC, sourceHandle: "out", target: MUX, targetHandle: mux.slots[0].id },
  );
  return { graph: { nodes, edges }, fps: video?.fps };
}

/** The whole analysis: every frame, cropped and scaled down, as yuv444p10le y4m. */
export function analysisCommand(g: Graph, nodeId: string, crop?: Crop): MeasureCommand {
  const d = g.nodes.find((n) => n.id === nodeId)?.data as Hdr10PlusNodeData | undefined;
  return measureCommand(g, nodeId, { crop, width: d?.analysisWidth || 960, pix: "yuv444p10le" });
}

/**
 * The job's encode with the analysis of `nodeId` as one more Output: the frames are decoded once
 * and `split` between the encoders and the y4m `pipe:1` that Rust measures. Without the leading
 * run options; stdout carries the y4m, so the job's `-progress` must go to stderr. Not for a
 * stream copy (its analysis decodes the copy after the encode).
 */
export function encodeMeasureCommand(g: Graph, nodeId: string, crop?: Crop): MeasureCommand {
  const node = g.nodes.find((n) => n.id === nodeId);
  if (node?.data.kind !== "hdr10plus") return { args: [], error: "Not an HDR10+ node." };
  if (hdr10plusCopySource(g, nodeId)) return { args: [], error: "A stream copy is measured after the encode." };
  const feed = g.edges.find((e) => e.target === nodeId && e.targetHandle === HDR10PLUS_FRAMES);
  if (!feed) return { args: [], error: "Connect the frames to analyse (normally the encoder's input)." };
  const o: MeasureOpts = { crop, width: node.data.analysisWidth || 960, pix: "yuv444p10le" };
  const outputs = serialize(g).outputs.length;
  const { graph, fps } = withMeasureBranch(g, { node: feed.source, pad: feed.sourceHandle ?? "" }, o);
  const ser = serialize(graph);
  const err = ser.diagnostics.find((d) => d.severity === "error");
  if (err) return { args: [], error: err.message };
  const args = measureOutputArgs(ser.args, o);
  // the y4m Output must be one more, after the job's own
  if (!args || ser.outputs.length !== outputs + 1) return { args: [], error: "Could not build the combined encode and analysis command." };
  return { args, durationSec: ser.durationSec, fps };
}

const COPY_SRC = "__hdr10plus.copy";

/**
 * The analysis of a stream copy: the copied stream itself (the video-only MP4 the job extracts
 * from the temp file), decoded with its Input's decoder options but without -ss/-t. A copy starts
 * at the keyframe before -ss, so it has more frames than the trimmed Input decodes to.
 */
export function copyAnalysisCommand(g: Graph, nodeId: string, extracted: string, crop?: Crop): MeasureCommand {
  const d = g.nodes.find((n) => n.id === nodeId)?.data as Hdr10PlusNodeData | undefined;
  const copy = hdr10plusCopySource(g, nodeId);
  const input = copy && g.nodes.find((n) => n.id === copy.inputId);
  if (!d || !copy || input?.data.kind !== "input") return { args: [], error: "The packets are not copied from an Input." };
  const o = input.data.options;
  const stream = input.data.probe?.streams.find((s) => s.index === copy.streamIndex);
  const total = Number(input.data.probe?.format.duration);
  const dur = o.t.trim() ? parseTime(o.t) : Number.isFinite(total) ? total - (parseTime(o.ss) ?? 0) : undefined;
  const base = newInputData(extracted);
  const data: InputNodeData = {
    ...base,
    probe: stream ? { streams: [{ ...stream, index: 0 }], format: dur !== undefined && dur > 0 ? { duration: String(dur) } : {} } : undefined,
    options: { ...base.options, hwaccel: o.hwaccel, hwaccel_device: o.hwaccel_device, gpuFrames: o.gpuFrames, threads: o.threads },
  };
  const one: Graph = { nodes: [{ id: COPY_SRC, position: { x: 0, y: 0 }, data }], edges: [] };
  return measureFrom(one, { node: COPY_SRC, pad: "f0" }, { crop, width: d.analysisWidth || 960, pix: "yuv444p10le", fpsMode: "passthrough" });
}

/** One full-size frame per sample time, spread over the video like the Letterbox filter does. */
export function cropCommands(g: Graph, nodeId: string): { commands: string[][]; error?: string } {
  const d = g.nodes.find((n) => n.id === nodeId)?.data as Hdr10PlusNodeData | undefined;
  const base = measureCommand(g, nodeId, { pix: "yuv420p10le", frames: 1 });
  if (base.error) return { commands: [], error: base.error };
  const dur = base.durationSec;
  if (!dur || dur <= 0) return { commands: [], error: "The length of the video is unknown, so black bars can not be detected. Set the crop to none or by hand." };
  const n = Math.max(1, Math.min(100, d?.cropSamples || 24));
  // skip intros and end credits in longer videos
  const [start, end] = dur >= 60 ? [0.1, 0.9] : [0, 1];
  const commands: string[][] = [];
  for (let i = 0; i < n; i++) {
    const t = dur * (start + ((end - start) * (i + 0.5)) / n);
    const c = measureCommand(g, nodeId, { offset: Math.round(t * 1000) / 1000, pix: "yuv420p10le", frames: 1 });
    if (c.error) return { commands: [], error: c.error };
    commands.push(c.args);
  }
  return { commands };
}

// ---------------------------------------------------------------- job plan

/** What Rust's hdr10plus_analyse gets as `options`. */
export interface SceneOptions {
  perFrame: boolean;
  sceneThreshold: number;
  sceneRatio: number;
  minSceneLen: number;
  percentiles: string;
}

export interface Hdr10PlusAnalysis {
  nodeId: string;
  /** Measure the frames, or use `jsonPath` as it is. */
  analyse: boolean;
  /** The JSON the inject steps read: the picked file, or where the analysis writes. */
  jsonPath: string;
  crop: "auto" | "none" | Crop;
  blackLevel: number;
  options: SceneOptions;
  /**
   * Stream copy: measure the copied stream, extracted from the temp file to `extracted` (by
   * `extractArgs`), so only after the encode. Otherwise the analysis runs next to the encode.
   */
  fromCopy?: { extracted: string; extractArgs: string[] };
}

export interface Hdr10PlusStreamStep {
  nodeId: string;
  /** Index of the stream in its Output (-map order). */
  streamIndex: number;
  /** Video-only MP4 copied out of the temp file, and the same with HDR10+. */
  extracted: string;
  injected: string;
  extractArgs: string[];
  /**
   * Leading frames that may get the first frame's metadata: a stream copy cut with -ss can start
   * with frames that can't be decoded (open GOP), so they were not measured. 0 for encodes.
   */
  maxLeadIn: number;
}

/** See `Hdr10PlusStreamStep.maxLeadIn`; more than an open GOP's leading pictures. */
export const MAX_COPY_LEAD_IN = 32;

export interface Hdr10PlusOutputStep {
  muxerId: string;
  finalPath: string;
  tempPath: string;
  streams: Hdr10PlusStreamStep[];
  remuxArgs: string[];
}

export interface Hdr10PlusPlan {
  analyses: Hdr10PlusAnalysis[];
  outputs: Hdr10PlusOutputStep[];
  /** Everything to delete when the job ends. */
  tempFiles: string[];
}

/** "C:/v/movie.mkv" → "C:/v/movie" */
const stem = (path: string) => /^(.*?)(\.[^./\\]*)?$/.exec(path)![1];

const QUIET = ["-v", "error", "-nostdin", "-hide_banner", "-y"];

/** The steps a job runs besides the encode, for the HDR10+ streams of `ser`. Empty when there are none. */
export function hdr10plusPlan(g: Graph, ser: SerializeResult): Hdr10PlusPlan {
  const plan: Hdr10PlusPlan = { analyses: [], outputs: [], tempFiles: [] };
  const nodes = new Map(g.nodes.map((n) => [n.id, n]));
  const jsonOf = new Map<string, string>();

  for (const o of ser.outputs) {
    if (!o.tempPath) continue;
    const m = nodes.get(o.nodeId) as GNode<MuxerNodeData>;
    const steps: Hdr10PlusStreamStep[] = [];
    o.streams.forEach((j, i) => {
      if (!j.hdr10plus) return;
      const extracted = `${stem(o.tempPath!)}.v${i}.mp4`;
      const injected = `${stem(o.tempPath!)}.v${i}.hdr10plus.mp4`;
      // no chapters: the mp4 muxer would add them as a second (text) track; the remux takes them from the temp file
      const extractArgs = [...QUIET, "-i", o.tempPath!, "-map", `0:${i}`, "-map_chapters", "-1", "-c", "copy", "-f", "mp4", extracted];
      steps.push({ nodeId: j.hdr10plus, streamIndex: i, extracted, injected, extractArgs, maxLeadIn: j.source.kind === "copy" ? MAX_COPY_LEAD_IN : 0 });
      plan.tempFiles.push(extracted, injected);

      // one analysis per node, even when it feeds several streams
      if (!jsonOf.has(j.hdr10plus)) {
        const d = nodes.get(j.hdr10plus)!.data as Hdr10PlusNodeData;
        const analyse = d.source !== "json";
        const k = jsonOf.size;
        const jsonPath = !analyse ? d.jsonPath.trim() : d.saveJson ? `${stem(o.path)}${k ? `.${k}` : ""}.hdr10plus.json` : `${stem(o.tempPath!)}.${k}.json`;
        if (analyse && !d.saveJson) plan.tempFiles.push(jsonPath);
        jsonOf.set(j.hdr10plus, jsonPath);
        plan.analyses.push({
          nodeId: j.hdr10plus,
          analyse,
          jsonPath,
          crop: d.crop === "auto" || d.crop === "none" ? d.crop : (parseCrop(d.crop) ?? "none"),
          blackLevel: d.blackLevel,
          options: { perFrame: d.perFrame, sceneThreshold: d.sceneThreshold, sceneRatio: d.sceneRatio, minSceneLen: d.minSceneLen, percentiles: d.percentiles },
          ...(analyse && j.source.kind === "copy" ? { fromCopy: { extracted, extractArgs } } : {}),
        });
      }
    });

    // the final file: the temp file's streams, HDR10+ streams taken from their injected MP4s
    const args = [...QUIET, "-i", o.tempPath];
    for (const s of steps) args.push("-i", s.injected);
    o.streams.forEach((_, i) => {
      const k = steps.findIndex((s) => s.streamIndex === i);
      args.push("-map", k >= 0 ? `${k + 1}:0` : `0:${i}`);
    });
    args.push("-map_metadata", "0", "-map_chapters", "0", "-c", "copy");
    // stream metadata (language, title …) from the temp file; one explicit mapping turns off
    // ffmpeg's default per-stream copy, so every stream gets one
    o.streams.forEach((_, i) => args.push(`-map_metadata:s:${i}`, `0:s:${i}`));
    for (const s of steps) {
      const slot = m.data.slots.find((x) => x.id === o.streams[s.streamIndex].slotId);
      if (slot?.tag.trim()) args.push(`-tag:${s.streamIndex}`, slot.tag.trim());
      if (slot?.disposition) args.push(`-disposition:${s.streamIndex}`, slot.disposition);
    }
    if (needsExplicitFormat(m.data)) args.push("-f", m.data.format);
    if (m.data.faststart && isMp4Family(resolveFormat(m.data))) args.push("-movflags", "+faststart");
    args.push(o.partPath ?? o.path);
    plan.outputs.push({ muxerId: o.nodeId, finalPath: o.path, tempPath: o.tempPath, streams: steps, remuxArgs: args });
    plan.tempFiles.push(o.tempPath);
  }
  return plan;
}
