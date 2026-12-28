// Graph → ffmpeg argv. Pure and deterministic: same graph, same command.
import {
  MEDIA_LETTER,
  type Diagnostic,
  type ResolvedEncoderData,
  type GEdge,
  type GNode,
  type Graph,
  type InputNodeData,
  type Media,
  type MuxerNodeData,
  type ParamValue,
} from "../model/types";
import { resolveEncoders } from "../model/encoders";
import { activeGraph } from "../model/active";
import { inputDemuxArgs } from "../model/sequence";
import { encoderOnGpuFrames, framesOnGpu, gpuResidency, needsVulkanFrames, transferInto, uploadDevice, vulkanUploadDevice } from "../model/hw";
import { encoderUploadFormat, type VideoFormat } from "../model/format";
import { filterDefOf, filterUploadFormat, needsExactFrames } from "../nodes/defs/generic";
import { negotiate } from "../validation/negotiate";
import { getEncoderSchema, isParamVisible, withDefaults } from "../nodes/defs/encoders";
import { findPad, getPads, HDR10PLUS_IN, parseInputPad, typeRelativeIndex } from "../nodes/defs";
import { isMp4Family, needsExplicitFormat, resolveFormat } from "../validation/compat";
import { FilterGraphBuilder, type FrameSource, type Label } from "./filtergraph";
import { partFilePath, writesPartFile } from "../model/partFile";

export interface StreamJob {
  muxerId: string;
  slotId: string;
  edgeId: string;
  media: Media;
  /** Type-relative output index within its muxer (v:0, a:1 ...). */
  outIndex: number;
  source:
    | { kind: "copy"; inputId: string; streamIndex: number }
    | { kind: "encode"; encoderId: string; frames?: FrameSource };
  /** The HDR10+ node the packets pass through on their way to the Output. */
  hdr10plus?: string;
}

/** "C:/v/movie.mkv" → "C:/v/movie.hdr10plus-tmp.mkv": where an Output with HDR10+ streams is written first. */
export function hdr10plusTempPath(path: string, suffix = ""): string {
  const m = /^(.*?)(\.[^./\\]*)?$/.exec(path)!;
  return `${m[1]}.hdr10plus-tmp${suffix}${m[2] ?? ""}`;
}

export interface SerializeResult {
  args: string[];
  diagnostics: Diagnostic[];
  jobs: StreamJob[];
  inputOrder: string[];
  /**
   * Output files in command order; `streams` are their mapped streams in -map order (ffmpeg's #file:index).
   * An Output with HDR10+ streams is written to `tempPath`; the job then injects the metadata and writes `path`.
   * With `partFiles`, `partPath` is where `path` is written first (by ffmpeg, or by the HDR10+ remux); the job renames it.
   */
  outputs: { nodeId: string; path: string; tempPath?: string; partPath?: string; streams: StreamJob[] }[];
  /** Expected output duration in seconds, for progress display. */
  durationSec?: number;
}

type Arg = string | Label;

const val = (v: ParamValue) => (typeof v === "boolean" ? (v ? "1" : "0") : String(v));

export function inputStreamSpec(input: GNode<InputNodeData>, inputIdx: number, streamIndex: number): string | undefined {
  const streams = input.data.probe?.streams;
  if (!streams) return undefined;
  const rel = typeRelativeIndex(streams, streamIndex);
  if (!rel) return undefined;
  const letter = MEDIA_LETTER[rel.media];
  return rel.count === 1 ? `${inputIdx}:${letter}` : `${inputIdx}:${letter}:${rel.k}`;
}

/** Name of the Vulkan device the command creates for uploads (`-init_hw_device vulkan=vk`). */
export const VULKAN_DEVICE = "vk";

export function encoderArgs(d: ResolvedEncoderData, spec: string, opts: { gpuFrames?: boolean } = {}): string[] {
  const schema = getEncoderSchema(d.codec, d.media);
  const out = [`-c:${spec}`, d.codec];
  const params = withDefaults(schema, d.params);
  for (const p of schema.params) {
    if (!p.flag || !isParamVisible(p, params)) continue;
    // nvenc encodes on the device its GPU frames live on; -gpu would be ignored
    if (p.name === "gpu" && opts.gpuFrames) continue;
    // Vulkan encoders take Vulkan frames only: their pixel format is applied at the upload
    if (p.name === "pix_fmt" && needsVulkanFrames(d.codec)) continue;
    const v = params[p.name];
    const s = val(v);
    if (s === "" || s === "auto") continue;
    if (v === p.default && !p.emitDefault) continue;
    out.push(`-${p.flag}:${spec}`, s);
  }
  for (const [flag, v] of schema.derived?.(params) ?? []) out.push(`-${flag}:${spec}`, v);
  for (const kv of d.extra) {
    const k = kv.key.trim().replace(/^-+/, "");
    if (!k) continue;
    out.push(`-${k}:${spec}`, kv.value);
  }
  return out;
}

export interface SerializeOptions {
  /**
   * For the AI copy: name every filter after its node (`scale@filter-1a`, see `tagInstances`) and
   * write HDR10+ Outputs to their real path. Not for running.
   */
  instanceIds?: boolean;
  /** For jobs: Outputs that write one ordinary file are written to `<name>.part.<ext>` (`writesPartFile`). */
  partFiles?: boolean;
}

export function serialize(input: Graph, opts: SerializeOptions = {}): SerializeResult {
  // disabled Outputs (and what only feeds them) are not part of the command
  const graph = activeGraph(resolveEncoders(input));
  const diagnostics: Diagnostic[] = [];
  const nodes = new Map(graph.nodes.map((n) => [n.id, n]));
  const residency = gpuResidency(graph);
  const edges = graph.edges;
  const incoming = (nodeId: string, padId: string): GEdge | undefined =>
    edges.find((e) => e.target === nodeId && e.targetHandle === padId);

  const muxers = graph.nodes.filter((n): n is GNode<MuxerNodeData> => n.data.kind === "muxer");
  if (muxers.length === 0) {
    const anyOutput = input.nodes.some((n) => n.data.kind === "muxer");
    diagnostics.push({ severity: "info", message: anyOutput ? "All Outputs are disabled." : "Add an Output node to produce a command." });
  }

  // ---- 1. resolve what feeds every muxer slot
  const jobs: StreamJob[] = [];
  for (const m of muxers) {
    const counters: Partial<Record<Media, number>> = {};
    for (const slot of m.data.slots) {
      const slotEdge = incoming(m.id, slot.id);
      if (!slotEdge) continue;
      let e = slotEdge;
      // an HDR10+ node passes its packets through: the stream comes from what feeds it
      let hdr10plus: string | undefined;
      if (nodes.get(e.source)?.data.kind === "hdr10plus") {
        hdr10plus = e.source;
        const up = incoming(e.source, HDR10PLUS_IN);
        if (!up) continue; // reported by validate()
        if (nodes.get(up.source)?.data.kind === "hdr10plus") {
          diagnostics.push({ severity: "error", nodeId: hdr10plus, message: "Only one HDR10+ node per stream." });
          continue;
        }
        e = up;
      }
      const src = nodes.get(e.source);
      const pad = findPad(src, e.sourceHandle, "source");
      if (!src || !pad) {
        diagnostics.push({ severity: "error", nodeId: m.id, edgeId: e.id, message: "Connection to a missing pad." });
        continue;
      }
      const media = pad.type.media as Media;
      const outIndex = (counters[media] = (counters[media] ?? -1) + 1);
      const base = { muxerId: m.id, slotId: slot.id, edgeId: slotEdge.id, media, outIndex, ...(hdr10plus ? { hdr10plus } : {}) };
      if (src.data.kind === "input" && pad.type.domain === "packets") {
        jobs.push({ ...base, source: { kind: "copy", inputId: src.id, streamIndex: parseInputPad(pad.id)!.streamIndex } });
      } else if (src.data.kind === "encoder" && (src.data as ResolvedEncoderData).missingParams) {
        // reported by validate(); the stream can not be encoded without settings
        counters[media]!--;
        continue;
      } else if (src.data.kind === "encoder") {
        const fe = incoming(src.id, "in");
        if (!fe) diagnostics.push({ severity: "error", nodeId: src.id, message: "Encoder has no frames input." });
        jobs.push({
          ...base,
          source: { kind: "encode", encoderId: src.id, frames: fe ? { nodeId: fe.source, padId: fe.sourceHandle ?? "" } : undefined },
        });
      } else {
        diagnostics.push({ severity: "error", nodeId: m.id, edgeId: e.id, message: "Outputs accept packets from an Encoder or an Input (stream copy)." });
      }
    }
  }

  // ---- 2. input order: first use while walking outputs in order
  const inputOrder: string[] = [];
  const useInput = (id: string) => {
    if (!inputOrder.includes(id)) inputOrder.push(id);
  };
  const walk = (src: FrameSource | undefined, seen = new Set<string>()) => {
    if (!src || seen.has(src.nodeId)) return;
    seen.add(src.nodeId);
    const n = nodes.get(src.nodeId);
    if (!n) return;
    if (n.data.kind === "input") return useInput(n.id);
    if (n.data.kind !== "filter") return;
    const ins = edges.filter((e) => e.target === n.id);
    const order = getPads(n).inputs.map((p) => p.id);
    ins.sort((a, b) => order.indexOf(a.targetHandle ?? "") - order.indexOf(b.targetHandle ?? ""));
    for (const e of ins) walk({ nodeId: e.source, padId: e.sourceHandle ?? "" }, seen);
  };
  for (const j of jobs) {
    if (j.source.kind === "copy") useInput(j.source.inputId);
    else walk(j.source.frames);
  }

  const inputIdx = new Map(inputOrder.map((id, i) => [id, i]));
  for (const id of inputOrder) {
    const n = nodes.get(id) as GNode<InputNodeData>;
    if (!n.data.path.trim()) {
      diagnostics.push({ severity: "error", nodeId: id, message: "Input has no file." });
    } else if (!n.data.probe) {
      diagnostics.push({ severity: "error", nodeId: id, message: n.data.probeError ?? "Input has not been probed yet." });
    }
  }

  const specOf = (inputId: string, streamIndex: number) => {
    const n = nodes.get(inputId) as GNode<InputNodeData> | undefined;
    const idx = inputIdx.get(inputId);
    if (!n || idx === undefined) return undefined;
    const spec = inputStreamSpec(n, idx, streamIndex);
    if (!spec && n.data.probe) {
      diagnostics.push({ severity: "error", nodeId: inputId, message: `Stream #${streamIndex} no longer exists in this file.` });
    }
    return spec;
  };

  // ---- 3. filtergraph
  // frames move between system and GPU memory where a GPU node meets a CPU one (or one of the other API)
  const neg = negotiate(graph);
  let vulkanUploads = false;
  /**
   * GPU filters with several inputs need the same software format on all of them (overlay_vulkan:
   * "Mismatching sw formats", overlay_cuda fails too): an upload into a later input takes the
   * first input's format in GPU memory.
   */
  const firstInputFormat = (consumer: GNode, src: FrameSource): string | undefined => {
    if (consumer.data.kind !== "filter") return undefined;
    const def = filterDefOf(consumer.data);
    const pads = def?.inputs(consumer.data.params).filter((p) => p.type.media === "video") ?? [];
    if (!def?.gpu || pads.length < 2) return undefined;
    const e0 = incoming(consumer.id, pads[0].id);
    if (!e0 || (e0.source === src.nodeId && (e0.sourceHandle ?? "") === src.padId)) return undefined;
    const f0 = neg.padFormat(e0.source, e0.sourceHandle ?? "");
    if (f0?.media !== "video") return undefined;
    return f0.hw === def.gpu ? f0.pix_fmt : filterUploadFormat(def, f0.pix_fmt);
  };
  const transfer = (consumerId: string, src: FrameSource): string | undefined => {
    const consumer = nodes.get(consumerId);
    if (!consumer) return undefined;
    let t = transferInto(graph, residency, consumer, src);
    const f = neg.padFormat(src.nodeId, src.padId);
    let pix = f?.media === "video" ? f.pix_fmt : undefined;
    const cd = consumer.data.kind === "filter" ? filterDefOf(consumer.data) : undefined;
    if (!t && cd && f?.media === "video" && needsExactFrames(cd.ffName, f)) {
      const e = edges.find((x) => x.target === consumerId && x.source === src.nodeId && x.sourceHandle === src.padId);
      // frames uploaded again have the exact size; only the first input sets the output's
      if (e?.targetHandle === cd.inputs({})[0]?.id) t = { download: "cuda", upload: "cuda" };
    }
    if (!t) {
      // Vulkan encoders take nv12 / p010le only, also from frames that already are in Vulkan memory
      if (consumer.data.kind !== "encoder" || !needsVulkanFrames((consumer.data as ResolvedEncoderData).codec)) return undefined;
      const want = encoderUploadFormat("vulkan", pix);
      return framesOnGpu(graph, residency, src.nodeId, src.padId) === "vulkan" && want !== pix ? `libplacebo=format=${want}` : undefined;
    }
    const parts: string[] = [];
    if (t.download) {
      pix ??= "nv12";
      parts.push(`hwdownload,format=${pix}`);
    }
    if (t.upload) {
      // a Vulkan encoder's pixel format is applied here, since it takes no -pix_fmt
      const ed = consumer.data.kind === "encoder" ? (consumer.data as ResolvedEncoderData) : undefined;
      const set = ed?.params.pix_fmt && ed.params.pix_fmt !== "auto" ? String(ed.params.pix_fmt) : undefined;
      const up = cd ? (firstInputFormat(consumer, src) ?? filterUploadFormat(cd, pix)) : encoderUploadFormat(t.upload, set ?? pix);
      // a CPU filter may hand out another format than it got (hqdn3d turns nv12 into yuv420p), so it is always named
      const fromFilter = !t.download && nodes.get(src.nodeId)?.data.kind === "filter";
      const fmt = up && (up !== pix || fromFilter) ? `format=${up},` : "";
      if (t.upload === "cuda") {
        const dev = uploadDevice(graph, consumerId);
        parts.push(`${fmt}hwupload_cuda${dev ? `=device=${dev}` : ""}`);
      } else {
        vulkanUploads = true;
        parts.push(`${fmt}hwupload`);
      }
    }
    return parts.join(",");
  };
  const fg = new FilterGraphBuilder(
    nodes,
    edges,
    (src) => {
      const p = parseInputPad(src.padId);
      return p ? specOf(src.nodeId, p.streamIndex) : undefined;
    },
    diagnostics,
    transfer,
    opts.instanceIds,
    (n) => {
      const e = edges.find((x) => x.target === n.id);
      const f = e && neg.padFormat(e.source, e.sourceHandle ?? "");
      return f?.media === "video" ? f : ({ media: "video" } satisfies VideoFormat);
    },
  );
  const sinks = jobs.flatMap((j) => (j.source.kind === "encode" && j.source.frames ? [j.source.frames] : []));
  fg.plan(sinks);

  // ---- 4. per-output args
  const outArgs: Arg[] = [];
  const outputs: SerializeResult["outputs"] = [];
  for (const m of muxers) {
    const mine = jobs.filter((j) => j.muxerId === m.id);
    if (mine.length === 0) {
      diagnostics.push({ severity: "error", nodeId: m.id, message: "Output has no streams connected." });
      continue;
    }
    if (!m.data.path.trim()) {
      diagnostics.push({ severity: "error", nodeId: m.id, message: "Output has no file name." });
    }
    const tempPath =
      !opts.instanceIds && mine.some((j) => j.hdr10plus) && m.data.path.trim() ? hdr10plusTempPath(m.data.path.trim()) : undefined;
    const mapped: StreamJob[] = [];
    for (const j of mine) {
      const spec = `${MEDIA_LETTER[j.media]}:${j.outIndex}`;
      if (j.source.kind === "copy") {
        const s = specOf(j.source.inputId, j.source.streamIndex);
        if (!s) continue;
        outArgs.push("-map", s, `-c:${spec}`, "copy");
      } else {
        const enc = nodes.get(j.source.encoderId) as GNode<ResolvedEncoderData>;
        let r = j.source.frames ? fg.ref(j.source.frames) : undefined;
        if (!r) continue;
        const t = j.source.frames && transfer(enc.id, j.source.frames);
        if (t) r = fg.wrap(r, t);
        if (r.kind === "input") outArgs.push("-map", r.spec);
        else {
          r.label.final = true;
          outArgs.push("-map", r.label);
        }
        outArgs.push(...encoderArgs(enc.data, spec, { gpuFrames: encoderOnGpuFrames(graph, residency, enc.id) }));
      }
      mapped.push(j);
      const slot = m.data.slots.find((s) => s.id === j.slotId)!;
      if (slot.tag.trim()) outArgs.push(`-tag:${spec}`, slot.tag.trim());
      if (slot.language.trim()) outArgs.push(`-metadata:s:${spec}`, `language=${slot.language.trim()}`);
      if (slot.title.trim()) outArgs.push(`-metadata:s:${spec}`, `title=${slot.title.trim()}`);
      if (slot.disposition) outArgs.push(`-disposition:${spec}`, slot.disposition);
    }
    const fmt = resolveFormat(m.data);
    if (needsExplicitFormat(m.data)) outArgs.push("-f", m.data.format);
    if (m.data.faststart && isMp4Family(fmt)) outArgs.push("-movflags", "+faststart");
    if (m.data.shortest) outArgs.push("-shortest");
    if (fmt === "image2") {
      if (m.data.singleImage) outArgs.push("-frames:v", "1", "-update", "1");
      else if (m.data.startNumber?.trim()) outArgs.push("-start_number", m.data.startNumber.trim());
    }
    for (const kv of m.data.metadata) {
      if (kv.key.trim()) outArgs.push("-metadata", `${kv.key.trim()}=${kv.value}`);
    }
    const partPath = opts.partFiles && !opts.instanceIds && writesPartFile(m.data, fmt) ? partFilePath(m.data.path.trim()) : undefined;
    outArgs.push(tempPath ?? partPath ?? m.data.path.trim());
    outputs.push({ nodeId: m.id, path: m.data.path.trim(), ...(tempPath ? { tempPath } : {}), ...(partPath ? { partPath } : {}), streams: mapped });
    if (mine.filter((j) => j.source.kind === "encode").length > 0) {
      const encoders = mine.flatMap((j) => (j.source.kind === "encode" ? [j.source.encoderId] : []));
      const shared = encoders.filter((id) => jobs.some((o) => o.muxerId !== m.id && o.source.kind === "encode" && o.source.encoderId === id));
      for (const id of new Set(shared)) {
        diagnostics.push({ severity: "info", nodeId: id, message: "This encoder feeds several outputs; it is encoded once per output." });
      }
    }
  }

  // ---- 5. assemble: inputs, filtergraph, outputs
  const args: string[] = [];
  // hwupload into Vulkan frames needs a device; Vulkan filters on decoded frames use the frames' own
  if (vulkanUploads) {
    const dev = vulkanUploadDevice(graph);
    args.push("-init_hw_device", `vulkan=${VULKAN_DEVICE}${dev ? `:${dev}` : ""}`, "-filter_hw_device", VULKAN_DEVICE);
  }
  let durationSec: number | undefined;
  for (const id of inputOrder) {
    const n = nodes.get(id) as GNode<InputNodeData>;
    const o = n.data.options;
    if (o.hwaccel.trim()) {
      args.push("-hwaccel", o.hwaccel.trim());
      if (o.hwaccel_device?.trim()) args.push("-hwaccel_device", o.hwaccel_device.trim());
      const res = residency.get(id);
      if (res?.resident) args.push("-hwaccel_output_format", res.api);
    }
    if (o.threads.trim()) args.push("-threads", o.threads.trim());
    if (o.r.trim()) args.push("-r", o.r.trim());
    args.push(...inputDemuxArgs(o, n.data.path));
    if (o.ss.trim()) args.push("-ss", o.ss.trim());
    if (o.t.trim()) args.push("-t", o.t.trim());
    args.push("-i", n.data.path.trim());
    const total = Number(n.data.probe?.format.duration);
    const dur = o.t.trim() ? parseTime(o.t) : Number.isFinite(total) ? total - (parseTime(o.ss) ?? 0) : undefined;
    if (dur !== undefined && dur > 0) durationSec = Math.max(durationSec ?? 0, dur);
  }
  if (!fg.empty) args.push("-filter_complex", fg.build());
  args.push(...outArgs.map((a) => (typeof a === "string" ? a : `[${a.name}]`)));

  return { args, diagnostics, jobs, inputOrder, outputs, durationSec };
}

/** "90", "1:30", "00:01:30.5" → seconds. */
export function parseTime(s: string): number | undefined {
  const t = s.trim();
  if (!t) return undefined;
  const parts = t.split(":").map(Number);
  if (parts.some((p) => !Number.isFinite(p))) return undefined;
  return parts.reduce((acc, p) => acc * 60 + p, 0);
}
