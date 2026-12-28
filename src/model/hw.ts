// Hardware pipeline analysis: decides per Input whether decoded frames can stay in GPU
// memory (-hwaccel_output_format cuda / vulkan), and where frames have to move between system
// and GPU memory (an upload before a GPU filter, hwdownload before a CPU filter or encoder).
// Single source of truth for serializer, negotiation, diagnostics and inspector.
//
// Where frames live: an Input's frames are in its API's memory (CUDA or Vulkan) when it is
// resident; every GPU filter outputs frames in its API's memory (other frames are moved there in
// front of it); filters that never touch the pixels (FilterDef.anyMemory: fps, trim …) pass frames
// on in whatever memory they are; every other filter outputs system-memory frames. CUDA and Vulkan frames can't be
// mapped into each other here (hwmap fails on Windows), so they move through system memory.
import { getPads, nodeTitle, PARAMS_PAD, parseInputPad } from "../nodes/defs";
import { filterDefOf } from "../nodes/defs/generic";
import type { GEdge, GNode, Graph, InputNodeData, ResolvedEncoderData } from "./types";
import type { HwApi } from "./format";
import { resolveEncoders } from "./encoders";
import { activeGraph } from "./active";
import { selectorPick } from "./selectors";

export type { HwApi };

/** NVIDIA encoders (the ones with a -gpu option). */
export const isGpuEncoder = (codec: string) => /_nvenc$/.test(codec);

/** GPU frames an encoder takes: nvenc CUDA frames (system memory too), Vulkan encoders only Vulkan frames. */
export function encoderHwApi(codec: string): HwApi | undefined {
  if (isGpuEncoder(codec)) return "cuda";
  if (/_vulkan$/.test(codec)) return "vulkan";
  return undefined;
}

/** Vulkan encoders take nothing but Vulkan frames: system-memory frames are uploaded in front of them. */
export const needsVulkanFrames = (codec: string) => encoderHwApi(codec) === "vulkan";

/** The GPU memory an Input can decode into: its -hwaccel when that is cuda or vulkan. */
export function inputHwApi(d: InputNodeData): HwApi | undefined {
  const a = d.options.hwaccel.trim();
  return a === "cuda" || a === "vulkan" ? a : undefined;
}

export const apiLabel = (api: HwApi) => (api === "cuda" ? "CUDA" : "Vulkan");

export interface Residency {
  /** The API the Input decodes with. */
  api: HwApi;
  /** Emit -hwaccel_output_format <api> for this input. */
  resident: boolean;
  /** Why frames can't stay on the GPU (first other consumer found). */
  blocker?: { nodeId: string; label: string; reason: string };
  /** GPU consumers reached (encoder codecs / filter names), for the inspector explanation. */
  consumers: string[];
}

const hasPixFmt = (ed: ResolvedEncoderData) => !!ed.params.pix_fmt && ed.params.pix_fmt !== "auto";

/** Can this node take `api` frames as they are: a GPU filter of that API, or an encoder that takes them (without an explicit pixel format). */
function gpuConsumer(t: GNode, api: HwApi): { ok: true; name: string } | { ok: false; blocker: Residency["blocker"] } {
  if (t.data.kind === "encoder") {
    const ed = t.data as ResolvedEncoderData;
    const e = encoderHwApi(ed.codec);
    if (e !== api) return { ok: false, blocker: { nodeId: t.id, label: ed.codec, reason: e ? `${apiLabel(e)} encoder` : "CPU encoder" } };
    if (hasPixFmt(ed)) return { ok: false, blocker: { nodeId: t.id, label: ed.codec, reason: `explicit pixel format ${ed.params.pix_fmt}` } };
    return { ok: true, name: ed.codec };
  }
  if (t.data.kind === "filter") {
    const def = filterDefOf(t.data);
    if (def?.gpu !== api) return { ok: false, blocker: { nodeId: t.id, label: nodeTitle(t.data), reason: def?.gpu ? `${apiLabel(def.gpu)} filter` : "CPU filter" } };
    return { ok: true, name: def.ffName };
  }
  return { ok: true, name: "" };
}

/** A filter that passes frames on in whatever memory they are (fps, trim, setpts, setsar). */
export const passesFrames = (n: GNode | undefined): boolean => n?.data.kind === "filter" && !!filterDefOf(n.data)?.anyMemory;

/** Wires that take these frames to something that reads them: through filters that only pass them on. */
function readers(g: Graph, nodes: Map<string, GNode>, wires: GEdge[]): GEdge[] {
  const out: GEdge[] = [];
  const seen = new Set<string>();
  const todo = [...wires];
  while (todo.length) {
    const e = todo.shift()!;
    if (!passesFrames(nodes.get(e.target))) out.push(e);
    else if (!seen.has(e.target)) {
      seen.add(e.target);
      todo.push(...g.edges.filter((x) => x.source === e.target));
    }
  }
  return out;
}

/**
 * Per Input decoded with cuda or vulkan: can its decoded video frames stay on the GPU? They can
 * when every node the Input's video goes to directly (or through filters that only pass frames
 * on) takes that API's frames; later other nodes get a download instead. Other Inputs are absent.
 */
export function gpuResidency(graph: Graph): Map<string, Residency> {
  // a disabled Output's encoder must not keep frames off the GPU for the others
  const g = activeGraph(resolveEncoders(graph));
  const nodes = new Map(g.nodes.map((n) => [n.id, n]));
  const out = new Map<string, Residency>();

  for (const n of g.nodes) {
    if (n.data.kind !== "input") continue;
    const d = n.data;
    const api = inputHwApi(d);
    if (!api) continue;
    const res: Residency = { api, resident: false, consumers: [] };
    out.set(n.id, res);

    const videoStreams = new Set((d.probe?.streams ?? []).filter((s) => s.codec_type === "video").map((s) => s.index));
    const wires = g.edges.filter((e) => {
      if (e.source !== n.id) return false;
      const p = parseInputPad(e.sourceHandle ?? "");
      // without a probe we can't tell stream types; frames pads of unknown streams count as video
      return p?.domain === "frames" && (!d.probe || videoStreams.has(p.streamIndex));
    });
    if (wires.length === 0) continue;
    const starts = readers(g, nodes, wires);

    let ok = true;
    for (const e of starts) {
      const t = nodes.get(e.target);
      if (!t) continue;
      const c = gpuConsumer(t, api);
      if (c.ok) {
        if (c.name) res.consumers.push(c.name);
      } else if (ok) {
        ok = false;
        res.blocker = c.blocker;
      }
    }
    // the GPU nodes further down that the frames reach without leaving the GPU, for the explanation
    const seen = new Set<string>();
    const follow = (id: string) => {
      if (seen.has(id)) return;
      seen.add(id);
      const t = nodes.get(id);
      if (t?.data.kind !== "filter" || filterDefOf(t.data)?.gpu !== api) return;
      const outs = getPads(t).outputs.map((p) => p.id);
      for (const e of readers(g, nodes, g.edges.filter((x) => x.source === id && outs.includes(x.sourceHandle ?? "")))) {
        const n2 = nodes.get(e.target);
        const c = n2 && gpuConsumer(n2, api);
        if (c?.ok && c.name) res.consumers.push(c.name);
        follow(e.target);
      }
    };
    if (ok) for (const e of starts) follow(e.target);
    res.consumers = [...new Set(res.consumers)];
    res.resident = ok && d.options.gpuFrames !== "off";
  }
  return out;
}

/** The GPU memory the frames on (nodeId, output padId) are in, if any. */
export function framesOnGpu(g: Graph, res: Map<string, Residency>, nodeId: string, padId: string, depth = 0): HwApi | undefined {
  const n: GNode | undefined = g.nodes.find((x) => x.id === nodeId);
  if (!n) return undefined;
  if (n.data.kind === "input") {
    const p = parseInputPad(padId);
    const r = res.get(n.id);
    if (p?.domain !== "frames" || !r?.resident) return undefined;
    // only video is decoded into GPU memory
    const s = n.data.probe?.streams.find((x) => x.index === p.streamIndex);
    return !s || s.codec_type === "video" ? r.api : undefined;
  }
  // GPU filters always output frames in their API's memory: other frames are moved there in front of them
  if (n.data.kind === "filter") {
    if (!passesFrames(n)) return filterDefOf(n.data)?.gpu;
    const e = g.edges.find((x) => x.target === n.id);
    return e && depth < 200 ? framesOnGpu(g, res, e.source, e.sourceHandle ?? "", depth + 1) : undefined;
  }
  return undefined;
}

/** Where frames move in front of a node: downloaded from one GPU memory, then uploaded into another. */
export interface Transfer {
  download?: HwApi;
  upload?: HwApi;
}

/** The GPU frames a node takes: `required` when it takes nothing else (GPU filters, Vulkan encoders). */
function wants(consumer: GNode): { api: HwApi; required: boolean } | undefined {
  if (consumer.data.kind === "filter") {
    const api = filterDefOf(consumer.data)?.gpu;
    return api ? { api, required: true } : undefined;
  }
  if (consumer.data.kind === "encoder") {
    const ed = consumer.data as ResolvedEncoderData;
    const api = encoderHwApi(ed.codec);
    if (api === "vulkan") return { api, required: true };
    // nvenc takes CUDA frames as they are, unless a pixel format is set
    if (api === "cuda" && !hasPixFmt(ed)) return { api, required: false };
  }
  return undefined;
}

/**
 * Memory transfers needed where frames from `src` enter `consumer`: an upload in front of a GPU
 * filter or Vulkan encoder that gets system-memory frames, a download in front of a CPU filter or
 * encoder (or nvenc with an explicit pixel format) that gets GPU frames, both between CUDA and Vulkan.
 */
export function transferInto(g: Graph, res: Map<string, Residency>, consumer: GNode, src: { nodeId: string; padId: string }): Transfer | undefined {
  if (consumer.data.kind !== "filter" && consumer.data.kind !== "encoder") return undefined;
  if (passesFrames(consumer)) return undefined;
  const on = framesOnGpu(g, res, src.nodeId, src.padId);
  const want = wants(consumer);
  if (on && on === want?.api) return undefined;
  const t: Transfer = {};
  if (on) t.download = on;
  if (want?.required) t.upload = want.api;
  return t.download || t.upload ? t : undefined;
}

/** Does this nvenc encoder receive CUDA frames (so -gpu is ignored and must not be emitted)? */
export function encoderOnGpuFrames(g: Graph, res: Map<string, Residency>, encoderId: string): boolean {
  const e = g.edges.find((x) => x.target === encoderId && x.targetHandle === "in");
  const enc = g.nodes.find((x) => x.id === encoderId);
  return !!e && !!enc && framesOnGpu(g, res, e.source, e.sourceHandle ?? "") === "cuda" && gpuConsumer(enc, "cuda").ok;
}

/**
 * CUDA device for an upload in front of `nodeId`: the GPU of the cuda Input upstream, if one is
 * set; for a CPU-decoded Input the batch lane's GPU (`uploadGpu`), if any.
 */
export function uploadDevice(g: Graph, nodeId: string): string {
  const inp = upstreamInput(g, nodeId);
  if (!inp) return "";
  return inputHwApi(inp.data) === "cuda" ? inp.data.options.hwaccel_device.trim() : (inp.data.uploadGpu ?? "").trim();
}

/**
 * The Vulkan device for uploads (`-init_hw_device vulkan=vk:<n> -filter_hw_device vk`): the
 * device of the first Vulkan-decoded Input that sets one, "" for ffmpeg's default (device 0).
 * Vulkan numbers GPUs in its own order, not CUDA's.
 */
export function vulkanUploadDevice(g: Graph): string {
  for (const n of g.nodes) {
    if (n.data.kind !== "input" || inputHwApi(n.data) !== "vulkan") continue;
    const dev = n.data.options.hwaccel_device.trim();
    if (dev) return dev;
  }
  return "";
}

/** The Input upstream of a node's frames input, if any (for "follows the Input's GPU"). */
export function upstreamInput(g: Graph, nodeId: string, depth = 0): GNode<InputNodeData> | undefined {
  if (depth > 200) return undefined;
  // follow the frames, not an encoder parameters wire
  const e = g.edges.find((x) => x.target === nodeId && x.targetHandle !== PARAMS_PAD);
  if (!e) return undefined;
  const src = g.nodes.find((x) => x.id === e.source);
  if (!src) return undefined;
  if (src.data.kind === "input") return src as GNode<InputNodeData>;
  if (src.data.kind === "selector") return selectorPick(g, src.id).input;
  return upstreamInput(g, src.id, depth + 1);
}
