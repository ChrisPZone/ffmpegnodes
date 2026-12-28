// Graph-level checks beyond "does it serialize": availability, codec/container fit,
// profile vs pixel format, implicit conversions.
import { TEN_BIT_PIX_FMTS } from "../model/format";
import { apiLabel, encoderOnGpuFrames, framesOnGpu, gpuResidency, inputHwApi, isGpuEncoder, needsVulkanFrames, transferInto, type HwApi } from "../model/hw";
import type { Capabilities, Diagnostic, FilterNodeData, GNode, GpuInfo, Graph, Hdr10PlusNodeData, InputNodeData, MuxerNodeData, ResolvedEncoderData } from "../model/types";
import { resolveEncoders } from "../model/encoders";
import { inactiveNodes } from "../model/active";
import { drawnDiagnostics, forEachDiagnostics, selectorDiagnostics, throughSelector } from "../model/selectors";
import { letterboxDiagnostics, LETTERBOX_ID } from "../model/letterbox";
import { isSequencePattern, toFramePattern } from "../model/sequence";
import { DEFAULT_AUTO_NAME, encoderDefaults, getPads, HDR10PLUS_FRAMES, HDR10PLUS_IN, hdr10plusCopySource, nodeTitle, PARAMS_PAD, parseInputPad } from "../nodes/defs";
import { parseCrop } from "../serializer/hdr10plus";
import { filterDefOf, readsPadding } from "../nodes/defs/generic";
import { DEEP_IMAGE_PIX_FMT, EIGHT_BIT_IMAGE_FMTS, getEncoderSchema, isParamVisible, withDefaults } from "../nodes/defs/encoders";
import type { SerializeResult } from "../serializer";
import { checkCompat, checkImageCodec, extensionOf, IMAGE_EXT_CODEC, isMp4Family, resolveFormat } from "./compat";
import { conversionAt, type Negotiation } from "./negotiate";

/** Ids of every node fed, directly or not, by `id`. */
function downstream(g: Graph, id: string): Set<string> {
  const seen = new Set<string>();
  const todo = [id];
  while (todo.length) {
    const cur = todo.pop()!;
    for (const e of g.edges) if (e.source === cur && !seen.has(e.target)) (seen.add(e.target), todo.push(e.target));
  }
  return seen;
}

const norm = (p: string) => p.trim().replace(/\\/g, "/").toLowerCase();

const uploadFilter = (api: HwApi) => (api === "cuda" ? "hwupload_cuda" : "hwupload");

export function validate(graph: Graph, ser: SerializeResult, neg: Negotiation, caps?: Capabilities, gpus?: GpuInfo[]): Diagnostic[] {
  const g = resolveEncoders(graph);
  const out: Diagnostic[] = [...ser.diagnostics, ...selectorDiagnostics(graph), ...forEachDiagnostics(graph)];
  const nodes = new Map(g.nodes.map((n) => [n.id, n]));
  const inEdge = (id: string, pad: string) => g.edges.find((e) => e.target === id && e.targetHandle === pad);

  const residency = gpuResidency(g);
  const gpuIndexes = gpus?.map((x) => String(x.index));

  for (const n of g.nodes) {
    const d = n.data;
    if (d.kind === "input") {
      if (d.probeError) out.push({ severity: "error", nodeId: n.id, message: d.probeError });
      const r = residency.get(n.id);
      if (r?.blocker && d.options.gpuFrames !== "off") {
        out.push({
          severity: "info",
          nodeId: n.id,
          message: `Decoded frames are copied to system memory because ${r.blocker.label} (${r.blocker.reason}) uses them.${
            r.blocker.reason === "CPU filter" ? ` Use GPU filters such as Scale (${apiLabel(r.api)}) to keep them on the GPU.` : ""
          }`,
        });
      }
      if (d.sequence?.missingCount && isSequencePattern(d.path)) {
        const first = d.sequence.missing[0];
        out.push({ severity: "warning", nodeId: n.id, message: `${d.sequence.missingCount} frames of the sequence are missing. ffmpeg stops reading at the first gap (frame ${first}).` });
      }
      if (d.options.loop.trim() === "1" && !d.options.t.trim()) {
        const reach = downstream(g, n.id);
        const outs = g.nodes.filter((m) => m.data.kind === "muxer" && reach.has(m.id));
        if (!outs.length || outs.some((m) => !(m.data as MuxerNodeData).shortest)) {
          out.push({ severity: "warning", nodeId: n.id, message: "Loop repeats the images forever. Set a duration (-t), or turn on \"End with shortest stream\" on the Output." });
        }
      }
      const dev = d.options.hwaccel_device?.trim();
      if (d.options.hwaccel === "cuda" && dev && gpuIndexes && !gpuIndexes.includes(dev)) {
        out.push({ severity: "warning", nodeId: n.id, message: `GPU ${dev} was not found (available: ${gpuIndexes.join(", ") || "none"}).` });
      }
    }
    if (d.kind === "filter" && filterDefOf(d)) {
      const def = filterDefOf(d)!;
      if (caps && caps.filters.length && !caps.filters.some((f) => f.name === def.ffName)) {
        out.push({ severity: "error", nodeId: n.id, message: `Filter "${def.ffName}" is not available in this ffmpeg build.` });
      }
    }
    if (d.kind === "filter" && d.defId === LETTERBOX_ID) {
      const e = g.edges.find((x) => x.target === n.id);
      const f = e ? neg.padFormat(e.source, e.sourceHandle ?? "") : undefined;
      out.push(...letterboxDiagnostics(g, n as GNode<typeof d>, f?.media === "video" ? f : undefined));
    }
    if (d.kind === "filter" && d.generic) {
      const e = g.edges.find((x) => x.target === n.id);
      const f = e ? neg.padFormat(e.source, e.sourceHandle ?? "") : undefined;
      if (f?.media === "video" && f.hw === "vulkan" && readsPadding(d.generic.name, f)) {
        const other = d.generic.name === "scale_vulkan" ? "Scale (Vulkan)" : d.generic.name === "chromaber_vulkan" ? "" : "Rotate / Flip (Vulkan)";
        out.push({
          severity: "warning",
          nodeId: n.id,
          message: `${d.generic.name} reads the padding of ${f.pix_fmt} frames as picture at ${f.width}×${f.height}, which shifts the image by a few pixels.${other ? ` Use ${other} instead.` : ""}`,
        });
      }
    }
    if (d.kind === "filter" && d.generic?.error) {
      out.push({ severity: "warning", nodeId: n.id, message: `Could not read the options of "${d.generic.name}" (${d.generic.error}). Only "Extra options" can be set.` });
    }
    if (d.kind === "filter" && filterDefOf(d)) {
      // frames that change between system and GPU memory in front of this filter
      for (const e of g.edges.filter((x) => x.target === n.id)) {
        const t = transferInto(g, residency, n, { nodeId: e.source, padId: e.sourceHandle ?? "" });
        if (t?.download && t.upload) {
          out.push({
            severity: "info",
            nodeId: n.id,
            edgeId: e.id,
            message: `Frames are copied from ${apiLabel(t.download)} to ${apiLabel(t.upload)} memory here, through system memory (hwdownload, then ${uploadFilter(t.upload)}).`,
          });
        } else if (t?.download) {
          out.push({ severity: "info", nodeId: n.id, edgeId: e.id, message: `${nodeTitle(d)} runs on the CPU: frames are copied from the GPU to system memory here (hwdownload).` });
        } else if (t?.upload) {
          const api = t.upload;
          const up = uploadFilter(api);
          const src = nodes.get(e.source);
          const inp = src?.data.kind === "input" ? (src as GNode<InputNodeData>) : undefined;
          const fix =
            inp && inputHwApi(inp.data) !== api
              ? { label: `Decode with ${api}`, nodeId: inp.id, patch: { options: { ...inp.data.options, hwaccel: api, hwaccel_device: "", gpuFrames: "auto" } } }
              : inp && inp.data.options.gpuFrames === "off"
                ? { label: "Keep frames on GPU", nodeId: inp.id, patch: { options: { ...inp.data.options, gpuFrames: "auto" } } }
                : undefined;
          const blocker = inp ? residency.get(inp.id)?.blocker : undefined;
          out.push({
            severity: "info",
            nodeId: n.id,
            edgeId: e.id,
            message:
              inp && inputHwApi(inp.data) === api && blocker
                ? `Frames are uploaded to the GPU here (${up}): ${blocker.label} (${blocker.reason}) makes the Input decode into system memory.`
                : inp
                  ? `Frames are uploaded to the GPU here (${up}). Decoding with ${api} would keep them on the GPU from the start.`
                  : `Frames are uploaded to the GPU here (${up}), after ${src ? nodeTitle(src.data) : "a CPU node"}.`,
            fix,
          });
        }
      }
    }
    if (d.kind === "encoder" && needsVulkanFrames((d as ResolvedEncoderData).codec)) {
      const ed = d as ResolvedEncoderData;
      const e = g.edges.find((x) => x.target === n.id && x.targetHandle === "in");
      const pix = ed.params.pix_fmt && ed.params.pix_fmt !== "auto" ? String(ed.params.pix_fmt) : "";
      if (pix && e && framesOnGpu(g, residency, e.source, e.sourceHandle ?? "") === "vulkan") {
        out.push({
          severity: "warning",
          nodeId: n.id,
          message: `Pixel format ${pix} is not applied: ${ed.codec} gets frames that are already in Vulkan memory.`,
          fix: ed.paramsId ? { label: "Use auto", nodeId: ed.paramsId, patch: { params: { ...ed.params, pix_fmt: "auto" } } } : undefined,
        });
      }
    }
    if (d.kind === "encoder" && !(d as ResolvedEncoderData).missingParams && isGpuEncoder((d as ResolvedEncoderData).codec)) {
      const gpu = String((d as ResolvedEncoderData).params.gpu ?? "").trim();
      if (gpu && gpuIndexes && !gpuIndexes.includes(gpu) && !encoderOnGpuFrames(g, residency, n.id)) {
        out.push({ severity: "warning", nodeId: n.id, message: `GPU ${gpu} was not found (available: ${gpuIndexes.join(", ") || "none"}).` });
      }
    }
    if (d.kind === "filter") {
      const outs = getPads(n).outputs;
      if (!g.edges.some((e) => e.source === n.id && outs.some((p) => p.id === e.sourceHandle))) {
        out.push({ severity: "warning", nodeId: n.id, message: "Filter output is not used." });
      }
    }
    if (d.kind === "hdr10plus") checkHdr10Plus(g, n as GNode<Hdr10PlusNodeData>, out);
    if (d.kind === "encoder") {
      checkEncoder(n as GNode<ResolvedEncoderData>, out, caps, (pad) => {
        const e = inEdge(n.id, pad);
        return e ? neg.padFormat(e.source, e.sourceHandle ?? "") : undefined;
      });
      if (!g.edges.some((e) => e.source === n.id)) out.push({ severity: "warning", nodeId: n.id, message: "Encoder output is not connected to an Output." });
    }
  }

  // container compatibility per output stream
  for (const j of ser.jobs) {
    const m = nodes.get(j.muxerId) as GNode<MuxerNodeData>;
    const fmt = resolveFormat(m.data);
    let codecId: string | undefined;
    if (j.source.kind === "copy") {
      const inp = nodes.get(j.source.inputId) as GNode<InputNodeData>;
      const idx = j.source.streamIndex;
      codecId = inp.data.probe?.streams.find((s) => s.index === idx)?.codec_name;
    } else {
      const enc = nodes.get(j.source.encoderId) as GNode<ResolvedEncoderData>;
      // ffmpeg's own "(codec x)" beats our name-based guess for encoders without a schema
      codecId = caps?.encoders.find((e) => e.name === enc.data.codec)?.codec ?? getEncoderSchema(enc.data.codec, enc.data.media).codecId;
    }
    const c = checkCompat(fmt, j.media, codecId);
    if (c.level !== "ok") out.push({ severity: c.level, nodeId: m.id, edgeId: j.edgeId, message: c.message! });
    if (j.hdr10plus && codecId && codecId !== "hevc" && codecId !== "av1") {
      out.push({ severity: "error", nodeId: j.hdr10plus, message: `HDR10+ needs HEVC or AV1; this stream is ${codecId}.` });
    }
    if (fmt === "image2" && j.media === "video") {
      const ic = checkImageCodec(m.data.path, codecId);
      if (ic.level !== "ok") {
        const want = IMAGE_EXT_CODEC[extensionOf(m.data.path)];
        const encName = want === "webp" ? "libwebp" : want;
        const enc = j.source.kind === "encode" ? (nodes.get(j.source.encoderId) as GNode<ResolvedEncoderData>) : undefined;
        out.push({
          severity: "error",
          nodeId: m.id,
          edgeId: j.edgeId,
          message: ic.message!,
          // the codec lives on the parameters node
          fix: enc?.data.paramsId ? { label: `Use ${encName}`, nodeId: enc.data.paramsId, patch: { codec: encName, params: encoderDefaults(encName, "video") } } : undefined,
        });
      }
    }

    const slotIdx = m.data.slots.findIndex((s) => s.id === j.slotId);
    const slot = m.data.slots[slotIdx];
    if (codecId === "hevc" && isMp4Family(fmt) && slot.tag.trim() !== "hvc1") {
      const slots = m.data.slots.map((s, i) => (i === slotIdx ? { ...s, tag: "hvc1" } : s));
      out.push({
        severity: "warning",
        nodeId: m.id,
        edgeId: j.edgeId,
        message: `H.265 in ${fmt?.toUpperCase()} needs -tag:v hvc1 to play on Apple devices.`,
        fix: { label: "Set tag hvc1", nodeId: m.id, patch: { slots } },
      });
    }
    if (j.source.kind === "copy" && !fmt && m.data.path.trim()) {
      out.push({ severity: "warning", nodeId: m.id, message: "Unknown file extension; choose a container format." });
    }
  }

  // image sequences need a frame number in the file name (or a single image)
  for (const o of ser.outputs) {
    const m = nodes.get(o.nodeId) as GNode<MuxerNodeData>;
    if (resolveFormat(m.data) !== "image2" || m.data.singleImage || !o.path || isSequencePattern(o.path)) continue;
    out.push({
      severity: "error",
      nodeId: m.id,
      message: 'An image sequence needs a frame number in the file name, e.g. frames_%05d.png (or turn on "Single image").',
      fix: { label: "Number the frames", nodeId: m.id, patch: { path: toFramePattern(m.data.path.trim()) } },
    });
  }

  // file name collisions
  const outPaths = new Map<string, string>();
  for (const o of ser.outputs) {
    const p = norm(o.path);
    if (!p) continue;
    if (outPaths.has(p)) out.push({ severity: "error", nodeId: o.nodeId, message: `Two outputs write to ${o.path}.` });
    outPaths.set(p, o.nodeId);
    for (const id of ser.inputOrder) {
      const inp = nodes.get(id) as GNode<InputNodeData>;
      if (norm(inp.data.path) === p) out.push({ severity: "error", nodeId: o.nodeId, message: "Output would overwrite one of its inputs." });
    }
  }
  out.push(...batchDiagnostics(graph, g));
  // nodes that only feed disabled Outputs don't run: their problems don't count
  const inactive = inactiveNodes(g);
  if (!inactive.size) return dedupe(drawnDiagnostics(out));
  const edgeTarget = new Map(g.edges.map((e) => [e.id, e.target]));
  const kept = out.filter((d) => !(d.nodeId && inactive.has(d.nodeId)) && !(d.edgeId && inactive.has(edgeTarget.get(d.edgeId) ?? "")));
  for (const n of g.nodes) {
    if (n.data.kind === "muxer" && n.data.disabled) kept.push({ severity: "info", nodeId: n.id, message: "Disabled: this Output is not rendered." });
  }
  return dedupe(drawnDiagnostics(kept));
}

/** HDR10+ node wiring and source; the codec is checked per output stream in validate(). */
function checkHdr10Plus(g: Graph, n: GNode<Hdr10PlusNodeData>, out: Diagnostic[]) {
  const d = n.data;
  const inEdge = (pad: string) => g.edges.find((e) => e.target === n.id && e.targetHandle === pad);
  const packets = inEdge(HDR10PLUS_IN);
  if (!packets) out.push({ severity: "error", nodeId: n.id, message: "Connect the encoded video to the packets input." });
  if (!g.edges.some((e) => e.source === n.id)) out.push({ severity: "warning", nodeId: n.id, message: "Connect the packets output to an Output." });
  if (d.source === "json") {
    if (!d.jsonPath.trim()) out.push({ severity: "error", nodeId: n.id, message: "Pick an HDR10+ JSON file." });
  } else {
    const frames = inEdge(HDR10PLUS_FRAMES);
    if (hdr10plusCopySource(g, n.id)) {
      // a copy cuts at keyframes, so its own frames are measured (after the encode)
      if (frames) out.push({ severity: "info", nodeId: n.id, message: "Stream copy: the copied video is measured; the frames input is not used." });
    } else if (!frames) {
      out.push({ severity: "error", nodeId: n.id, message: "Connect the frames to analyse (normally the encoder's input)." });
    } else if (packets && g.nodes.find((x) => x.id === packets.source)?.data.kind === "encoder") {
      const enc = g.edges.find((e) => e.target === packets.source && e.targetHandle === "in");
      if (enc && (enc.source !== frames.source || enc.sourceHandle !== frames.sourceHandle)) {
        out.push({ severity: "warning", nodeId: n.id, message: "The analysed frames are not the ones the encoder gets; the metadata may not fit the video." });
      }
    }
    if (d.crop !== "auto" && d.crop !== "none" && !parseCrop(d.crop)) {
      out.push({ severity: "error", nodeId: n.id, message: `Black bars: "${d.crop}" is not auto, none or W:H:X:Y.` });
    }
  }
  // HDR10+ describes PQ (HDR10) video
  const trc = measuredTransfer(g, n.id);
  if (trc && !isPq(trc)) {
    out.push({ severity: "warning", nodeId: n.id, message: `The measured video is ${trc}, not PQ (smpte2084). HDR10+ is meant for HDR10 video.` });
  }
}

const isPq = (trc: string) => /^(smpte2084|2084|pq)$/i.test(trc.trim());

/**
 * Transfer of the video an HDR10+ node describes: the copied stream's, or that of the frames it
 * measures, following them back through filters. undefined when unknown (no probe tag, or a
 * filter such as tonemap or lut3d may change it).
 */
export function measuredTransfer(g: Graph, nodeId: string): string | undefined {
  const streamTrc = (input: GNode, index: number) =>
    (input.data as InputNodeData).probe?.streams.find((s) => s.index === index && s.codec_type === "video")?.color_transfer || undefined;
  const copy = hdr10plusCopySource(g, nodeId);
  if (copy) {
    const input = g.nodes.find((x) => x.id === copy.inputId);
    return input && streamTrc(input, copy.streamIndex);
  }
  let e = g.edges.find((x) => x.target === nodeId && x.targetHandle === HDR10PLUS_FRAMES);
  for (let depth = 0; e && depth < 200; depth++) {
    const src = throughSelector(g, e.source, e.sourceHandle ?? "");
    if (!src) return undefined;
    if (src.node.data.kind === "input") {
      const pad = parseInputPad(src.handle);
      return pad ? streamTrc(src.node, pad.streamIndex) : undefined;
    }
    if (src.node.data.kind !== "filter") return undefined;
    const set = transferSetBy(src.node.data);
    if (set !== null) return set;
    const id = src.node.id;
    e = g.edges.find((x) => x.target === id && x.targetHandle !== PARAMS_PAD);
  }
  return undefined;
}

/** Filters that may change the transfer but don't say to what. */
const OPAQUE_TRANSFER = new Set(["tonemap", "tonemap_opencl", "tonemap_vaapi", "lut3d", "lut1d", "haldclut", "lut", "lutrgb", "lutyuv", "geq", "libplacebo"]);

/** The transfer a filter sets: a value, undefined (changed, unknown to what), or null (passed through). */
function transferSetBy(d: FilterNodeData): string | undefined | null {
  const name = filterDefOf(d)?.ffName ?? d.generic?.name ?? d.defId;
  const p = (k: string) => {
    const v = d.params[k];
    return v === undefined || v === null || String(v).trim() === "" ? undefined : String(v).trim();
  };
  switch (name) {
    case "zscale": {
      const t = p("transfer") ?? p("t");
      return t && t !== "input" ? t : null;
    }
    case "setparams":
      return p("color_trc") ?? null;
    case "colorspace":
      return p("trc") ?? p("all") ?? null;
    case "libplacebo":
      // the Vulkan geometry nodes are made of it and leave the transfer alone
      if (d.defId !== "generic" && d.defId !== "lut3d_vulkan") return null;
      return p("color_trc") ?? undefined;
  }
  return OPAQUE_TRANSFER.has(name) ? undefined : null;
}

function checkEncoder(
  n: GNode<ResolvedEncoderData>,
  out: Diagnostic[],
  caps: Capabilities | undefined,
  incoming: (pad: string) => ReturnType<Negotiation["padFormat"]>,
) {
  const d = n.data;
  if (d.missingParams) {
    const m = `${d.media[0].toUpperCase()}${d.media.slice(1)}`;
    out.push({ severity: "error", nodeId: n.id, message: `${m} encoder has no parameters: connect ${m} Encoder Parameters to its parameters pad.` });
    return;
  }
  // settings live on the parameters node: quick fixes patch that node
  const target = d.paramsId ?? n.id;
  if (caps && caps.encoders.length && !caps.encoders.some((e) => e.name === d.codec)) {
    out.push({ severity: "error", nodeId: n.id, message: `Encoder "${d.codec}" is not available in this ffmpeg build.` });
  }
  // options the chosen mode depends on (e.g. Bitrate in CBR) must not be empty
  const schema = getEncoderSchema(d.codec, d.media);
  const values = withDefaults(schema, d.params);
  for (const p of schema.params) {
    if (p.emitDefault && isParamVisible(p, values) && String(values[p.name]).trim() === "" && p.default !== "") {
      out.push({
        severity: "warning",
        nodeId: n.id,
        message: `${p.label ?? p.name} is empty; ffmpeg will use the encoder's default.`,
        fix: { label: `Use ${p.default}`, nodeId: target, patch: { params: { ...d.params, [p.name]: p.default } } },
      });
    }
  }
  const fmt = incoming("in");
  if (d.media === "video") {
    const profile = String(d.params.profile ?? "auto");
    const explicit = d.params.pix_fmt && d.params.pix_fmt !== "auto" ? String(d.params.pix_fmt) : undefined;
    const effective = explicit ?? (fmt?.media === "video" ? fmt.pix_fmt : undefined);
    // Vulkan encoders take a pixel format at the upload (p010le), nvenc on GPU frames can't
    const vulkan = needsVulkanFrames(d.codec);
    if (d.codec === "h264_vulkan" && effective && TEN_BIT_PIX_FMTS.test(effective)) {
      out.push({
        severity: "error",
        nodeId: n.id,
        message: `H.264 (Vulkan) encodes 8-bit only, but gets ${effective}.`,
        fix: { label: "Use nv12", nodeId: target, patch: { params: { ...d.params, pix_fmt: "nv12" } } },
      });
    }
    if (/10/.test(profile) && effective && !TEN_BIT_PIX_FMTS.test(effective) && d.params.highbitdepth !== true) {
      const onGpu = !explicit && fmt?.media === "video" && !!fmt.hw && !vulkan;
      out.push({
        severity: "error",
        nodeId: n.id,
        message: onGpu
          ? `Profile ${profile} needs 10-bit frames, but the GPU delivers ${effective}. Set Scale (CUDA) to format p010le or enable "10-bit from 8-bit input".`
          : `Profile ${profile} needs a 10-bit pixel format, but the encoder gets ${effective}.`,
        // an explicit pix_fmt would force GPU frames back into system memory, so only offer it off-GPU
        fix: onGpu
          ? "highbitdepth" in d.params
            ? { label: "10-bit from 8-bit input", nodeId: target, patch: { params: { ...d.params, highbitdepth: true } } }
            : undefined
          : { label: `Use ${vulkan ? "p010le" : "yuv420p10le"}`, nodeId: target, patch: { params: { ...d.params, pix_fmt: vulkan ? "p010le" : "yuv420p10le" } } },
      });
    }
  }
  const conv = conversionAt(fmt, d);
  if (schema.image && d.media === "video") {
    const src = fmt?.media === "video" ? fmt.pix_fmt : undefined;
    const set = d.params.pix_fmt && d.params.pix_fmt !== "auto" ? String(d.params.pix_fmt) : undefined;
    // auto keeps the depth (ffmpeg picks rgb48 / gbrp10 for 10-bit input); an explicit 8-bit format drops it
    if (src && TEN_BIT_PIX_FMTS.test(src) && d.codec === "mjpeg") {
      out.push({ severity: "warning", nodeId: n.id, message: `The source is ${src}, but JPEG keeps only 8 bits per channel. Use PNG, TIFF or DPX to keep the depth.` });
    } else if (src && TEN_BIT_PIX_FMTS.test(src) && set && EIGHT_BIT_IMAGE_FMTS.has(set)) {
      const deep = DEEP_IMAGE_PIX_FMT[d.codec];
      out.push({
        severity: "warning",
        nodeId: n.id,
        message: `The source is ${src} but ${set} keeps only 8 bits per channel; smooth gradients may band.`,
        fix: deep ? { label: `Use ${deep}`, nodeId: target, patch: { params: { ...d.params, pix_fmt: deep } } } : undefined,
      });
    }
    if (conv) {
      // YUV video becomes RGB images: expected, but the colour matrix decides how it looks
      out.push({
        severity: "info",
        nodeId: n.id,
        message: `Frames are converted for the images (${conv}). Untagged video is read as BT.601; if colours look off, set the input colour matrix with Scale.`,
      });
    }
    return;
  }
  if (conv) {
    // -ar/-ac on the encoder is the intended friendly path for audio (shown on the edge);
    // a silent pixel-format conversion is worth a warning.
    out.push({
      severity: d.media === "video" ? "warning" : "info",
      nodeId: n.id,
      message:
        d.media === "video"
          ? `ffmpeg will convert implicitly (${conv}). Add a Pixel format filter before the encoder to make it explicit.`
          : `ffmpeg resamples before encoding (${conv}).`,
    });
  }
  if (d.media === "audio" && fmt?.media === "audio" && (fmt.sample_rate ?? 0) > 96000 && (!d.params.ar || d.params.ar === "auto")) {
    out.push({
      severity: "warning",
      nodeId: n.id,
      message: `Incoming audio is ${fmt.sample_rate! / 1000} kHz (loudnorm upsamples to 192 kHz). Set a sample rate.`,
      fix: { label: "Set 48 kHz", nodeId: target, patch: { params: { ...d.params, ar: "48000" } } },
    });
  }
}

function dedupe(ds: Diagnostic[]): Diagnostic[] {
  const seen = new Set<string>();
  return ds.filter((d) => {
    const k = `${d.severity}|${d.nodeId}|${d.message}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/**
 * Batch lists (Input `batch`): one Input may have one, the Outputs it feeds need automatic names
 * (or every file writes to the same one), and direct stream wires only fit files with the same
 * stream numbers. `drawn` is the editor graph, `g` the resolved one.
 */
function batchDiagnostics(drawn: Graph, g: Graph): Diagnostic[] {
  const out: Diagnostic[] = [];
  const batched = drawn.nodes.filter((n) => n.data.kind === "input" && (n.data.batch?.items.some((x) => x.trim()) ?? false));
  if (!batched.length) return out;
  for (const n of batched.slice(1)) out.push({ severity: "error", nodeId: n.id, message: "Only one Input can have a batch list." });
  const inp = batched[0];
  const reach = downstream(g, inp.id);
  for (const n of g.nodes) {
    if (n.data.kind !== "muxer" || n.data.autoName || !reach.has(n.id)) continue;
    out.push({
      severity: "error",
      nodeId: n.id,
      message: "Batch: every file would write to this one path. Name the Output automatically.",
      fix: { label: "Name automatically", nodeId: n.id, patch: { autoName: { ...DEFAULT_AUTO_NAME } } },
    });
  }
  if (drawn.edges.some((e) => e.source === inp.id && parseInputPad(e.sourceHandle ?? ""))) {
    out.push({ severity: "warning", nodeId: inp.id, message: 'Batch: direct stream wires need the same stream numbers in every file. Right-click the Input → "Use selectors" to pick streams by rule.' });
  }
  return out;
}
