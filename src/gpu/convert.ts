// "Switch to GPU…": rewrites a graph built for the CPU so that decoding, filters and encoding run
// on CUDA or Vulkan where that gives the same result, and reports what happened to every node.
// Pure. Node ids, positions and pads stay, so wires don't change; only where the bit depth has to
// change in front of an encoder a Scale node may be added.
import { apiLabel, inputHwApi, passesFrames, upstreamInput } from "../model/hw";
import type { HwApi, VideoFormat } from "../model/format";
import { resolveEncoders } from "../model/encoders";
import { drawnId } from "../model/selectors";
import type { Capabilities, EncoderParamsNodeData, FilterNodeData, GEdge, GNode, GpuInfo, Graph, InputNodeData, ResolvedEncoderData, StreamInfo } from "../model/types";
import { nodeTitle, PARAMS_PAD, parseInputPad } from "../nodes/defs";
import { getEncoderSchema, isParamChanged, withDefaults } from "../nodes/defs/encoders";
import { defaultParams } from "../nodes/defs/filters";
import { filterDefOf } from "../nodes/defs/generic";
import { negotiate } from "../validation/negotiate";
import { gpuCodec, mapEncoder } from "./encoders";
import { formatFilter, is420, isTenBit, mapFilter } from "./filters";

export interface GpuEnv {
  caps?: Capabilities;
  /** NVIDIA GPUs in CUDA's order / all GPUs in Vulkan's order, when they are known. */
  gpus?: GpuInfo[];
  vulkanGpus?: GpuInfo[];
  newId: (kind: string) => string;
}

export interface GpuChange {
  nodeId: string;
  /** The node's title before the switch. */
  title: string;
  /** What tells it apart from others of its kind: the file, the filter's main settings, or the codec and the Outputs it is for. */
  detail: string;
  /** same: same picture and settings · approx: close, not identical · stay: not moved to this GPU API. */
  level: "same" | "approx" | "stay";
  /** What the node becomes, or why it stays. */
  text: string;
  notes: string[];
}

export interface GpuConversion {
  graph: Graph;
  changes: GpuChange[];
  /** Nodes that were switched or added. */
  changed: number;
}

/** Filters whose GPU version works a little differently; the others give the same picture. */
const APPROX: Record<string, string> = {
  scale: "Another scaler, so pixels differ slightly",
  bwdif: "The GPU version differs slightly",
  lut3d: "Colours differ slightly, and the result is 4:2:0. On the CPU, ffmpeg hands out 4:4:4 here",
  xfade: "The result is 4:2:0. On the CPU, ffmpeg hands out 4:4:4 here",
};

/** GPUs that can encode AV1: RTX 40 / 50, their workstation versions, and for Vulkan recent AMD and Intel ones. */
export const encodesAv1 = (name: string, api: HwApi) =>
  /\bRTX\s*(PRO\s*)?([45]0[5-9]0|[2-6]\d{3}\b.*(Ada|Blackwell))/i.test(name) || (api === "vulkan" && /\bRX\s*[79]\d{3}|\bArc\b/i.test(name));

/** Why the GPU can't decode this stream, or undefined when it can. */
function undecodable(s: StreamInfo, api: HwApi): string | undefined {
  const codec = s.codec_name ?? "";
  const modern = ["h264", "hevc", "av1", "vp9"].includes(codec);
  if (!modern && !(api === "cuda" && ["vp8", "mpeg1video", "mpeg2video", "vc1"].includes(codec))) return `${apiLabel(api)} can't decode ${codec || "this codec"}`;
  if (!is420(s.pix_fmt)) return `${apiLabel(api)} decodes 4:2:0 video only, this is ${s.pix_fmt}`;
  if (codec === "h264" && isTenBit(s.pix_fmt)) return `${apiLabel(api)} can't decode 10-bit H.264`;
  return undefined;
}

export function convertToGpu(graph: Graph, api: HwApi, env: GpuEnv): GpuConversion {
  // selectors and repeated nodes are resolved here; decisions are made per drawn node
  const r = resolveEncoders(graph);
  const neg = negotiate(r);
  const nodes = new Map(r.nodes.map((n) => [n.id, n]));
  const into = new Map<string, GEdge[]>();
  const outOf = new Map<string, GEdge[]>();
  for (const e of r.edges) {
    into.set(e.target, [...(into.get(e.target) ?? []), e]);
    outOf.set(e.source, [...(outOf.get(e.source) ?? []), e]);
  }
  const drawn = new Map(graph.nodes.map((n) => [n.id, n]));
  const name = apiLabel(api);
  const changes: GpuChange[] = [];
  const report = (nodeId: string, level: GpuChange["level"], text: string, notes: string[] = []) => {
    const n = drawn.get(nodeId);
    if (n) changes.push({ nodeId, title: nodeTitle(n.data), detail: detailOf(n), level, text, notes });
  };
  const fileName = (path: string) => path.split(/[\\/]/).pop() ?? "";
  /** File names of the Outputs that a parameters node's encoders write to. */
  const outputsOf = (paramsId: string): string[] => {
    const names = new Set<string>();
    const seen = new Set<string>();
    const todo = [...nodes.keys()].filter((id) => drawnId(id) === paramsId);
    while (todo.length) {
      const id = todo.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const d = nodes.get(id)?.data;
      if (d?.kind === "muxer") names.add(fileName(d.path));
      else todo.push(...(outOf.get(id) ?? []).map((e) => e.target));
    }
    return [...names].filter(Boolean);
  };
  const detailOf = (n: GNode): string => {
    const d = n.data;
    if (d.kind === "input") return fileName(d.path);
    if (d.kind === "encparams") {
      const schema = getEncoderSchema(d.codec, d.media);
      const to = outputsOf(n.id);
      return [schema.label, schema.summary?.(withDefaults(schema, d.params)), to.length ? `for ${to.join(", ")}` : ""].filter(Boolean).join(" · ");
    }
    if (d.kind !== "filter") return "";
    const def = filterDefOf(d);
    const params = { ...defaultParams(def?.params ?? []), ...d.params };
    const shown = (def?.params ?? []).filter((p) => (d.generic ? !p.ui && isParamChanged(p, d.params[p.name]) : p.face && p.type !== "bool" && (!p.visibleIf || p.visibleIf(params))));
    return shown
      .filter((p) => String(params[p.name] ?? "").trim() !== "")
      .map((p) => `${p.label ?? p.name} ${p.options?.find((o) => o.value === String(params[p.name]))?.label ?? params[p.name]}`)
      .join(", ");
  };
  const videoAt = (e: GEdge | undefined): VideoFormat | undefined => {
    const f = e && neg.padFormat(e.source, e.sourceHandle ?? "");
    return f?.media === "video" ? f : undefined;
  };

  // ---------------------------------------------------------------- inputs
  const inputs = new Set<string>();
  const videoWires = (n: GNode): GEdge[] => {
    const streams = (n.data as InputNodeData).probe?.streams;
    return (outOf.get(n.id) ?? []).filter((e) => {
      const p = parseInputPad(e.sourceHandle ?? "");
      if (p?.domain !== "frames") return false;
      return streams ? streams.find((s) => s.index === p.streamIndex)?.codec_type === "video" : true;
    });
  };
  for (const n of r.nodes) {
    if (n.data.kind !== "input") continue;
    const d = n.data;
    const wires = videoWires(n);
    if (!wires.length) continue;
    if (inputHwApi(d) === api) {
      inputs.add(n.id);
      continue;
    }
    const used = new Set(wires.map((e) => parseInputPad(e.sourceHandle ?? "")?.streamIndex));
    const why = d.probe?.streams.filter((s) => used.has(s.index)).map((s) => undecodable(s, api)).find(Boolean);
    if (why) {
      report(n.id, "stay", why);
      continue;
    }
    inputs.add(n.id);
    report(n.id, "same", `Decodes with ${name}`, d.probe ? [] : ["The file has not been read, so this is a guess"]);
  }

  // ---------------------------------------------------------------- encoders
  const encoders = new Map<string, GNode[]>(); // by parameters node
  for (const n of r.nodes) {
    if (n.data.kind !== "encoder" || n.data.media !== "video") continue;
    const id = (n.data as ResolvedEncoderData).paramsId;
    if (id) encoders.set(drawnId(id), [...(encoders.get(drawnId(id)) ?? []), n]);
  }
  const frameWire = (id: string) => (into.get(id) ?? []).find((e) => e.targetHandle !== PARAMS_PAD);
  const newSettings = new Map<string, { data: EncoderParamsNodeData; notes: string[]; text: string }>();
  const stays = new Map<string, string>(); // encoder parameters that stay, with the reason
  let av1Device: number | undefined;

  for (const [pid, encs] of encoders) {
    const p = drawn.get(pid);
    if (p?.data.kind !== "encparams") continue;
    const codec = p.data.codec;
    const mine = api === "cuda" ? /_nvenc$/ : /_vulkan$/;
    if (mine.test(codec)) continue; // already there
    const to = gpuCodec(codec, api);
    const target = (e: GNode) => {
      const set = String(p.data.kind === "encparams" ? (p.data.params.pix_fmt ?? "auto") : "auto");
      return set !== "auto" ? set : videoAt(frameWire(e.id))?.pix_fmt;
    };
    const why = ((): string | undefined => {
      if (!to) return /_(nvenc|vulkan)$/.test(codec) ? "Already a GPU encoder" : `There is no ${name} encoder for this format`;
      if (env.caps && !env.caps.encoders.some((e) => e.name === to)) return `This ffmpeg has no ${to}`;
      const odd = encs.map(target).find((f) => !is420(f));
      if (odd) return `It encodes ${odd}; the GPU encoders are used for 4:2:0 video only`;
      if (codec === "libx264" && encs.some((e) => isTenBit(target(e)))) return "GPUs can't encode 10-bit H.264";
      if (api === "vulkan" && encs.some((e) => (outOf.get(e.id) ?? []).some((x) => nodes.get(x.target)?.data.kind === "hdr10plus"))) return "HDR10+ is not tested with Vulkan encoders";
      if (codec === "libsvtav1") {
        const list = api === "cuda" ? env.gpus : env.vulkanGpus;
        const able = list?.find((g) => encodesAv1(g.name, api));
        if (list && !able) return "None of your GPUs can encode AV1";
        // the frames must reach that GPU: Inputs decode on it, CPU frames are uploaded to the first one
        const from = encs.map((e) => upstreamInput(r, e.id)?.id);
        if (able && able.index !== list![0]?.index && !from.every((id) => id && inputs.has(id)))
          return `Only ${able.name} can encode AV1, but frames decoded on the CPU go to your first GPU`;
        av1Device = able?.index;
      }
      return undefined;
    })();
    const m = why ? { stay: why } : mapEncoder(p.data, to!, api);
    if ("stay" in m) {
      stays.set(pid, m.stay);
      continue;
    }
    newSettings.set(pid, { data: { ...p.data, ...m.settings }, notes: m.notes, text: `${codec} → ${to}` });
  }
  const gpuEncoder = (n: GNode) => {
    const d = n.data as ResolvedEncoderData;
    return newSettings.has(drawnId(d.paramsId ?? "")) || (api === "cuda" ? /_nvenc$/ : /_vulkan$/).test(d.codec);
  };

  // ---------------------------------------------------------------- filters
  const mapped = new Map<string, FilterNodeData>(); // by drawn id
  const reasons = new Map<string, string>();
  for (const n of r.nodes) {
    if (n.data.kind !== "filter") continue;
    const def = filterDefOf(n.data);
    const id = drawnId(n.id);
    if (!def || def.media !== "video" || def.anyMemory || def.gpu === api || reasons.has(id)) continue;
    if (def.gpu) {
      reasons.set(id, `Already runs on ${apiLabel(def.gpu)}`);
      continue;
    }
    const wires = into.get(n.id) ?? [];
    const ins = def.inputs(n.data.params).map((pad) => videoAt(wires.find((e) => e.targetHandle === pad.id)));
    let m = mapFilter(n.data, api, ins);
    const needs = "stay" in m ? undefined : filterDefOf(m.data)?.ffName;
    if (needs && env.caps && !env.caps.filters.some((f) => f.name === needs)) m = { stay: `This ffmpeg has no ${needs}` };
    if ("stay" in m) {
      mapped.delete(id);
      reasons.set(id, m.stay);
    } else if (!mapped.has(id)) mapped.set(id, m.data);
  }

  // a filter between CPU nodes only stays there: copying the frames costs more than it saves
  const onGpu = (n: GNode | undefined): boolean => {
    if (n?.data.kind === "filter") return mapped.has(drawnId(n.id)) || filterDefOf(n.data)?.gpu === api;
    return n?.data.kind === "encoder" && gpuEncoder(n);
  };
  const readers = (id: string, wires = outOf.get(id) ?? [], seen = new Set<string>()): GNode[] =>
    wires.flatMap((e) => {
      const t = nodes.get(e.target);
      if (!t || seen.has(t.id) || (t.data.kind !== "filter" && t.data.kind !== "encoder")) return [];
      seen.add(t.id);
      return passesFrames(t) ? readers(t.id, undefined, seen) : [t];
    });
  const sources = (id: string, depth = 0): GNode[] =>
    (into.get(id) ?? []).flatMap((e) => {
      const s = nodes.get(e.source);
      if (!s || e.targetHandle === PARAMS_PAD || depth > 200) return [];
      return passesFrames(s) ? sources(s.id, depth + 1) : [s];
    });
  const givesGpu = (s: GNode) => (s.data.kind === "input" ? inputs.has(s.id) && readers(s.id, videoWires(s)).every(onGpu) : onGpu(s));
  for (let again = true; again; ) {
    again = false;
    for (const id of [...mapped.keys()]) {
      const copies = r.nodes.filter((n) => drawnId(n.id) === id);
      if (copies.some((n) => sources(n.id).some(givesGpu) || readers(n.id).some(onGpu))) continue;
      mapped.delete(id);
      reasons.set(id, "Its neighbours run on the CPU, so moving the frames there and back would cost more than it saves");
      again = true;
    }
  }

  // ---------------------------------------------------------------- bit depth at the encoders
  let edges = graph.edges;
  const added: GNode[] = [];
  const convertBefore = (encoderId: string, format: string) => {
    const e = edges.find((x) => x.target === encoderId && x.targetHandle !== PARAMS_PAD);
    if (!e) return;
    const label = isTenBit(format) ? "10-bit" : "8-bit";
    const src = mapped.get(e.source);
    const scales = src?.defId === "scale_cuda" || src?.defId === "scale_vulkan";
    if (src && scales && (!src.params.format || src.params.format === format) && edges.filter((x) => x.source === e.source).length === 1) {
      mapped.set(e.source, { ...src, params: { ...src.params, format } });
      return;
    }
    const [a, b] = [drawn.get(e.source), drawn.get(encoderId)];
    const id = env.newId("filter");
    const data = formatFilter(api, format);
    added.push({ id, position: { x: ((a?.position.x ?? 0) + (b?.position.x ?? 0)) / 2, y: ((a?.position.y ?? 0) + (b?.position.y ?? 0)) / 2 + 40 }, data });
    edges = edges.flatMap((x) =>
      x !== e ? [x] : [{ ...x, target: id, targetHandle: "in" }, { ...x, id: env.newId("e"), source: id, sourceHandle: "out" }],
    );
    changes.push({ nodeId: id, title: nodeTitle(data), detail: "", level: "same", text: `Added in front of the encoder for ${label}`, notes: [] });
  };
  for (const [pid, s] of newSettings) {
    const old = drawn.get(pid)!.data as EncoderParamsNodeData;
    const set = String(old.params.pix_fmt ?? "auto");
    if (set === "auto") continue;
    const ten = isTenBit(set);
    const encs = encoders.get(pid)!;
    const have = encs.map((e) => videoAt(frameWire(e.id))?.pix_fmt);
    // unknown and 4:2:2, 4:4:4 or RGB frames need the conversion as well
    const fits = (f?: string) => !!f && is420(f) && isTenBit(f) === ten;
    const fromGpu = encs.map((e) => sources(e.id).some(givesGpu));
    if (fromGpu.every(Boolean) && have.every(fits)) continue;
    if (fromGpu.every(Boolean) && ten && "highbitdepth" in s.data.params && have.every((f) => f && is420(f) && !isTenBit(f))) {
      s.data = { ...s.data, params: { ...s.data.params, highbitdepth: true } };
      continue;
    }
    if (!fromGpu.some(Boolean)) {
      // CPU frames are converted by the encoder's own pixel format
      const pix = api === "cuda" && !ten ? "yuv420p" : ten ? "p010le" : "nv12";
      s.data = { ...s.data, params: { ...s.data.params, pix_fmt: pix } };
      continue;
    }
    const done = new Set<string>();
    encs.forEach((e, i) => {
      const id = drawnId(e.id);
      if (done.has(id) || (fromGpu[i] && fits(have[i]))) return;
      done.add(id);
      convertBefore(id, ten ? "p010le" : "nv12");
    });
  }

  // ---------------------------------------------------------------- GPU for AV1
  const first = (api === "cuda" ? env.gpus : env.vulkanGpus)?.[0]?.index;
  const device = av1Device !== undefined && av1Device !== first ? String(av1Device) : "";
  for (const [pid, s] of newSettings) {
    if (!/^av1_/.test(s.data.codec)) continue;
    if (av1Device === undefined) s.notes.push(api === "cuda" ? "Needs an RTX 40 or newer" : "Needs a GPU that can encode AV1");
    else if (device && "gpu" in s.data.params) s.data = { ...s.data, params: { ...s.data.params, gpu: device } };
    newSettings.set(pid, s);
  }

  // ---------------------------------------------------------------- the new graph
  const out = graph.nodes.map((n): GNode => {
    const d = n.data;
    if (d.kind === "input" && inputs.has(n.id)) {
      const has = inputHwApi(d) === api;
      const on = d.options.hwaccel_device.trim();
      const move = av1Device !== undefined && (on === "" ? device !== "" : on !== String(av1Device));
      if (has && !move) return n;
      if (has) report(n.id, "same", `Moves to GPU ${av1Device}, the one that can encode AV1`);
      const options = { ...d.options, hwaccel: api, hwaccel_device: device, gpuFrames: has ? d.options.gpuFrames : ("auto" as const) };
      return { ...n, data: { ...d, options } };
    }
    if (d.kind === "filter") {
      const m = mapped.get(n.id);
      if (m) {
        report(n.id, APPROX[d.defId] ? "approx" : "same", d.defId === "letterbox" ? `Runs on ${name}` : nodeTitle(m), APPROX[d.defId] ? [APPROX[d.defId]] : []);
        return { ...n, data: m };
      }
      const why = reasons.get(n.id);
      if (why) report(n.id, "stay", why);
      return n;
    }
    if (d.kind === "encparams") {
      const s = newSettings.get(n.id);
      if (s) {
        report(n.id, "approx", s.text, s.notes);
        return { ...n, data: s.data };
      }
      const why = stays.get(n.id);
      if (why) report(n.id, "stay", why);
    }
    return n;
  });
  if (device) for (const c of changes) if (inputs.has(c.nodeId) && !c.text.startsWith("Moves")) c.notes.push(`Uses GPU ${device}, the one that can encode AV1`);

  const order = [...graph.nodes.map((n) => n.id), ...added.map((n) => n.id)];
  changes.sort((a, b) => order.indexOf(a.nodeId) - order.indexOf(b.nodeId));
  return { graph: { ...graph, nodes: [...out, ...added], edges }, changes, changed: changes.filter((c) => c.level !== "stay").length };
}
