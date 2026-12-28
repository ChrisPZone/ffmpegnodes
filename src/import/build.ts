// A parsed ffmpeg command → nodes and wires, the inverse of serialize(). Pure: probes and filter
// help texts come in through the context. Everything the importer drops or changes gets a note.
import type {
  Capabilities,
  EncoderMedia,
  EncoderParamsNodeData,
  FilterHelp,
  FilterNodeData,
  GEdge,
  GNode,
  Graph,
  InputNodeData,
  InputOptions,
  MuxerNodeData,
  MuxSlot,
  NodeData,
  ParamValues,
  ProbeResult,
  StreamInfo,
} from "../model/types";
import { framesPadId, getPads, newEncoderData, newEncoderParamsData, newInputData, newMuxerData, normalizeMuxerSlots, packetsPadId, PARAMS_PAD } from "../nodes/defs";
import { getEncoderSchema, isParamVisible, withDefaults, type EncoderParamDef } from "../nodes/defs/encoders";
import { encoderArgs, parseTime } from "../serializer";
import { EXT_FORMAT, extensionOf } from "../validation/compat";
import { isSequencePattern, splitPath } from "../model/sequence";
import { parseFiltergraph, type FgFilter, type Filtergraph } from "./filtergraph";
import { coerce, cudaCrop, curatedFilter, genericFilter, sameValue } from "./filters";
import { ratioText } from "../model/format";
import { FILTERS_BY_ID } from "../nodes/defs/filters";
import { filterText } from "../serializer/filtergraph";
import { negotiate } from "../validation/negotiate";
import type { ImportNote, ParsedCommand, RawOpt } from "./parseArgs";

export interface ImportContext {
  /** Probe of each input, by input index; undefined when the file could not be read. */
  probes: (ProbeResult | undefined)[];
  /** Why a probe failed, by input index. */
  probeErrors?: (string | undefined)[];
  /** Parsed `ffmpeg -h filter=` per filter name. */
  help: Record<string, FilterHelp | undefined>;
  caps?: Capabilities;
  /** The editor graph: Inputs with the same file and options are reused; the import goes below it. */
  existing?: Graph;
  /** Every encoder keeps its own parameters node, for comparing two imports (import/merge.ts). */
  separateParams?: boolean;
}

/** Which part of the command each node came from. */
export interface ImportTrace {
  /** Input node per -i. */
  inputs: string[];
  /** Output node per output file; its slots are in stream order. */
  outputs: string[];
  /** Filter node → its "@" name in the command. */
  instances: Record<string, string>;
}

export interface ImportResult {
  graph: Graph;
  notes: ImportNote[];
  /** Existing Inputs the import wires to. */
  reused: string[];
  trace: ImportTrace;
}

/** Note on "@" names; a merge uses the names, so it leaves the note out. */
export const NAMES_DROPPED = "Filter names after @ are left out.";

type FrameMedia = "video" | "audio";
interface Src {
  node: string;
  pad: string;
  media: FrameMedia | "subtitle";
}

const LETTER_MEDIA: Record<string, StreamInfo["codec_type"]> = { v: "video", V: "video", a: "audio", s: "subtitle", d: "data", t: "attachment" };
const MEDIA_LETTER: Record<string, string> = { video: "v", audio: "a", subtitle: "s", data: "d", attachment: "t" };

/** Filters ffmpegnodes writes itself: their output is what feeds them. */
const PASSTHROUGH = new Set(["split", "asplit", "hwupload", "hwupload_cuda", "hwdownload", "null", "anull", "copy", "acopy"]);
const SINKS = new Set(["nullsink", "anullsink"]);

/** Default encoders of a muxer, in preference order (ffmpeg's own choice when -c is not given). */
const FORMAT_CODECS: Record<string, Partial<Record<EncoderMedia, string[]>>> = {
  mp4: { video: ["libx264", "mpeg4"], audio: ["aac"], subtitle: ["mov_text"] },
  mov: { video: ["libx264", "mpeg4"], audio: ["aac"], subtitle: ["mov_text"] },
  ipod: { audio: ["aac"] },
  matroska: { video: ["libx264", "mpeg4"], audio: ["libvorbis", "ac3"], subtitle: ["ass"] },
  webm: { video: ["libvpx-vp9", "libvpx"], audio: ["libopus", "libvorbis"], subtitle: ["webvtt"] },
  mpegts: { video: ["mpeg2video"], audio: ["mp2", "ac3"] },
  avi: { video: ["mpeg4"], audio: ["libmp3lame", "ac3"] },
  mxf: { video: ["mpeg2video"], audio: ["pcm_s16le"] },
  mp3: { audio: ["libmp3lame"] },
  flac: { audio: ["flac"] },
  wav: { audio: ["pcm_s16le"] },
  ogg: { audio: ["libvorbis", "flac"] },
  opus: { audio: ["libopus"] },
  adts: { audio: ["aac"] },
  gif: { video: ["gif"] },
  srt: { subtitle: ["srt"] },
  webvtt: { subtitle: ["webvtt"] },
  ass: { subtitle: ["ass"] },
};
const IMAGE_ENCODER: Record<string, string> = { png: "png", jpg: "mjpeg", jpeg: "mjpeg", tif: "tiff", tiff: "tiff", dpx: "dpx", exr: "exr", bmp: "bmp", webp: "libwebp", tga: "targa" };
const TEXT_SUBS = new Set(["subrip", "srt", "ass", "ssa", "mov_text", "webvtt", "text"]);

/** Input options and the InputOptions field each one sets. */
const INPUT_OPTS: Record<string, keyof InputOptions> = {
  ss: "ss",
  t: "t",
  r: "r",
  threads: "threads",
  hwaccel: "hwaccel",
  hwaccel_device: "hwaccel_device",
  framerate: "framerate",
  start_number: "start_number",
  start_number_range: "start_number_range",
  pattern_type: "pattern_type",
  loop: "loop",
  layer: "exr_layer",
};

/** Output options that belong to the file, not to a stream's encoder. */
const FILE_OPTS = new Set(["map", "f", "movflags", "shortest", "metadata", "disposition", "tag", "c", "filter", "an", "vn", "sn", "dn", "ss", "t", "to", "start_number", "update", "frames"]);
/** Muxer and file options that can't be put on a node. */
const UNSUPPORTED_FILE = /^(map_metadata|map_chapters|attach|fs|timestamp|program|stream_group|fflags|avoid_negative_ts|max_interleave_delta|max_muxing_queue_size|muxdelay|muxpreload|copyts|start_at_zero|copytb|hls_.*|segment_.*|dash.*|seg_duration|window_size|frag_.*|brand|use_editlist|write_tmcd|id3v2_version|write_id3v1|flvflags|mpegts_.*|metadata_header_padding|reserve_index_space|cues_to_front|live|chunk_.*|strftime|reset_timestamps|ignore_unknown|copy_unknown|bsf|bitexact|stats_enc_.*|enc_time_base|fps_mode|vsync|async|apad|copyinkf|copypriorss|force_key_frames|top|sws_flags|autoscale|noautoscale|autorotate|noautorotate)$/;
/** Options that only mean something for one media when written without a stream specifier. */
const VIDEO_ONLY = new Set(["r", "s", "aspect", "pix_fmt", "vtag", "pass", "passlogfile", "g", "bf", "keyint_min", "sc_threshold", "x264opts", "x264-params", "x265-params", "svtav1-params", "crf", "preset", "tune", "profile", "level", "qp", "cq", "rc"]);
const AUDIO_ONLY = new Set(["ar", "ac", "sample_fmt", "channel_layout", "ch_layout", "vbr", "cutoff", "application", "compression_level"]);

/** Stream info of an output stream, for stream specifiers. */
interface OutStream {
  media: StreamInfo["codec_type"];
  /** Type-relative index in the output (v:1). */
  k: number;
  /** Index in the output. */
  i: number;
}

/** Does an output option's specifier ("", "v", "a:1", "2") select this stream? undefined: a specifier we can't read. */
export function specMatches(spec: string, s: OutStream): boolean | undefined {
  if (!spec) return true;
  const parts = spec.split(":");
  if (/^\d+$/.test(parts[0])) return parts.length === 1 ? Number(parts[0]) === s.i : undefined;
  const media = LETTER_MEDIA[parts[0]];
  if (!media) return undefined;
  if (media !== s.media) return false;
  if (parts.length === 1) return true;
  if (parts.length === 2 && /^\d+$/.test(parts[1])) return Number(parts[1]) === s.k;
  return undefined;
}

/** Input streams an input specifier ("0:v:1", "1:a", "0:3", "0") names; undefined when it can't be read. */
function inputStreams(streams: StreamInfo[], rest: string[]): StreamInfo[] | undefined {
  if (!rest.length) return streams;
  if (/^\d+$/.test(rest[0]) && rest.length === 1) return streams.filter((s) => s.index === Number(rest[0]));
  const media = LETTER_MEDIA[rest[0]];
  if (!media) return undefined;
  const of = streams.filter((s) => s.codec_type === media && !(rest[0] === "V" && s.disposition?.attached_pic));
  if (rest.length === 1) return of;
  if (rest.length === 2 && /^\d+$/.test(rest[1])) return of[Number(rest[1])] ? [of[Number(rest[1])]] : [];
  return undefined;
}

const pixels = (s: StreamInfo) => (s.width ?? 0) * (s.height ?? 0);

export function buildImportGraph(cmd: ParsedCommand, ctx: ImportContext, newId: (kind: string) => string): ImportResult {
  const notes: ImportNote[] = [...cmd.notes];
  const note = (level: ImportNote["level"], text: string) => {
    if (!notes.some((n) => n.text === text)) notes.push({ level, text });
  };
  const nodes: GNode[] = [];
  const edges: GEdge[] = [];
  const reused: string[] = [];
  const trace: ImportTrace = { inputs: [], outputs: [], instances: {} };
  const add = (data: NodeData) => {
    const id = newId(data.kind);
    nodes.push({ id, position: { x: 0, y: 0 }, data });
    return id;
  };
  const link = (source: string, sourceHandle: string, target: string, targetHandle: string) =>
    edges.push({ id: `e-${source}.${sourceHandle}-${target}.${targetHandle}`, source, sourceHandle, target, targetHandle });

  // ---------------------------------------------------------------- inputs
  const inputs: { id: string; streams?: StreamInfo[]; path: string }[] = [];
  cmd.inputs.forEach((inp, k) => {
    const data = newInputData(inp.path);
    let to: string | undefined;
    for (const o of inp.opts) {
      const field = INPUT_OPTS[o.name];
      // -hwaccel_device vk names a device of -init_hw_device
      const named = o.name === "hwaccel_device" && o.value !== undefined ? cmd.hwDevices[o.value] : undefined;
      if (named) data.options.hwaccel_device = named.device;
      else if (field && !o.spec && o.value !== undefined) (data.options[field] as string) = o.value;
      else if (o.name === "to" && !o.spec) to = o.value;
      else if (o.name === "hwaccel_output_format" && (o.value === "cuda" || o.value === "vulkan")) continue; // derived from the graph
      else note("warning", `Input option ${o.flag}${o.value !== undefined ? ` ${o.value}` : ""} is not imported.`);
    }
    if (to !== undefined) {
      const end = parseTime(to);
      const start = parseTime(data.options.ss) ?? 0;
      if (end !== undefined && !data.options.t) {
        data.options.t = String(Math.round((end - start) * 1000) / 1000);
        note("info", `-to ${to} became -t ${data.options.t}.`);
      } else note("warning", `-to ${to} is not imported.`);
    }
    const probe = ctx.probes[k];
    const same = ctx.existing?.nodes.find(
      (n): n is GNode<InputNodeData> => n.data.kind === "input" && n.data.path.trim() === inp.path.trim() && JSON.stringify(n.data.options) === JSON.stringify(data.options),
    );
    if (same) {
      reused.push(same.id);
      inputs.push({ id: same.id, streams: same.data.probe?.streams ?? probe?.streams, path: inp.path });
      return;
    }
    if (probe) {
      data.probe = probe;
      data.probedPath = inp.path;
    } else {
      data.probeError = ctx.probeErrors?.[k];
      note("warning", `Can't read ${inp.path}${ctx.probeErrors?.[k] ? ` (${ctx.probeErrors[k]})` : ""}. Its streams are not wired; pick the real file.`);
    }
    inputs.push({ id: add(data), streams: probe?.streams, path: inp.path });
  });

  /** "0:v:1" → that input stream; reports what it can't resolve. */
  const resolveInputSpec = (spec: string): { input: number; streams: StreamInfo[] } | undefined => {
    const [file, ...rest] = spec.replace(/\?$/, "").split(":");
    const k = Number(file);
    if (!/^\d+$/.test(file) || !cmd.inputs[k]) {
      note("error", `Stream ${spec} refers to an input that isn't there.`);
      return undefined;
    }
    const streams = inputs[k].streams;
    if (!streams) return undefined; // reported with the input
    const picked = inputStreams(streams, rest);
    if (!picked) {
      note("warning", `The stream specifier ${spec} is not supported.`);
      return undefined;
    }
    if (!picked.length && !spec.endsWith("?")) note("warning", `${cmd.inputs[k].path} has no stream ${spec}.`);
    return { input: k, streams: picked };
  };
  const frameSrc = (input: number, s: StreamInfo): Src | undefined =>
    s.codec_type === "video" || s.codec_type === "audio" || s.codec_type === "subtitle" ? { node: inputs[input].id, pad: framesPadId(s.index), media: s.codec_type } : undefined;

  // ---------------------------------------------------------------- filtergraphs
  const usedByComplex = new Set<string>();
  const droppedNoted = new Set<string>();
  const helpOf = (name: string) => ctx.help[name];

  /**
   * Adds a filtergraph's nodes. `open` gives the stream for an input pad that has no label
   * and no chain link. Returns the sources of labeled outputs nothing inside consumes, and of
   * the unlabeled ones.
   */
  const addFiltergraph = (fg: Filtergraph, open: (media: FrameMedia) => Src | undefined) => {
    const fs = fg.filters;
    const chainedTo = new Set(fs.flatMap((f) => (f.chainedFrom !== undefined ? [f.chainedFrom] : [])));
    /** The filter right behind this one in the same chain, with no label in between. */
    const next = (i: number) => (fs[i].outLabels.length ? -1 : fs.findIndex((x) => x.chainedFrom === i && !x.inLabels.length));
    // crop + scale_cuda is one Crop (CUDA) node
    const crops = new Map<number, FilterNodeData>();
    const swallowed = new Set<number>();
    fs.forEach((f, i) => {
      const n = next(i);
      if (f.name === "crop" && n >= 0 && fs[n].name === "scale_cuda") {
        const c = cudaCrop(f, fs[n]);
        if (c) crops.set(i, c.data);
        if (c && !c.scaled) swallowed.add(n);
      }
    });
    const kind = fs.map((f, i) => {
      if (swallowed.has(i)) return "pass" as const;
      if (SINKS.has(f.name)) return "sink" as const;
      if (PASSTHROUGH.has(f.name)) return "pass" as const;
      // ffmpegnodes adds the format conversion after a GPU download itself
      if (f.name === "format" && f.chainedFrom !== undefined && fs[f.chainedFrom].name === "hwdownload" && !f.inLabels.length) return "pass" as const;
      // … and the one in front of an upload
      if (f.name === "format" && !f.outLabels.length && fs.some((x) => x.chainedFrom === i && /^hwupload/.test(x.name))) return "pass" as const;
      return "node" as const;
    });
    for (let i = 0; i < fs.length; i++) {
      if (kind[i] === "node" || swallowed.has(i) || droppedNoted.has(fs[i].name)) continue;
      droppedNoted.add(fs[i].name);
      note("info", `${fs[i].name} is left out: ffmpegnodes adds it where it is needed.`);
    }
    const producer = new Map<string, { f: number; k: number }>();
    fs.forEach((f, i) => f.outLabels.forEach((l, k) => producer.set(l, { f: i, k })));
    const consumed = new Set(fs.flatMap((f) => f.inLabels));

    // nodes (generic filters need their pad count, which comes from labels and links)
    const nodeOf: (string | undefined)[] = [];
    const mediaGuess = (f: FgFilter): FrameMedia => (f.name.startsWith("a") && !["alphaextract", "alphamerge", "amplify", "atadenoise", "avgblur"].includes(f.name) ? "audio" : "video");
    fs.forEach((f, i) => {
      if (kind[i] !== "node") return;
      if (f.instance) note("info", NAMES_DROPPED);
      let data: FilterNodeData | undefined = crops.get(i) ?? curatedFilter(f);
      if (!data) {
        const g = genericFilter(f, {
          caps: ctx.caps,
          help: helpOf(f.name),
          inputs: f.inLabels.length + (f.chainedFrom !== undefined ? 1 : 0),
          outputs: f.outLabels.length + (chainedTo.has(i) ? 1 : 0),
          media: mediaGuess(f),
        });
        if (!g.known && ctx.caps) note("warning", `Your ffmpeg has no filter "${f.name}".`);
        data = g.data;
      }
      nodeOf[i] = add(data);
      if (f.instance) trace.instances[nodeOf[i]!] = f.instance;
    });
    const padsOf = (i: number) => {
      const id = nodeOf[i];
      const n = id ? nodes.find((x) => x.id === id) : undefined;
      return n ? getPads(n) : { inputs: [], outputs: [] };
    };

    // sources
    const passSrc = new Map<number, Src | undefined>();
    const outSrc = (i: number, k: number): Src | undefined => {
      if (kind[i] === "sink") return undefined;
      if (kind[i] === "pass") {
        if (!passSrc.has(i)) {
          passSrc.set(i, undefined); // cycle guard
          passSrc.set(i, inSrc(i, 0, undefined));
        }
        return passSrc.get(i);
      }
      const pad = padsOf(i).outputs[k];
      if (!pad) {
        note("error", `${fs[i].name} has no output #${k}.`);
        return undefined;
      }
      return { node: nodeOf[i]!, pad: pad.id, media: pad.type.media === "audio" ? "audio" : "video" };
    };
    const refs = (i: number) => {
      const f = fs[i];
      return [...f.inLabels.map((l) => ({ label: l })), ...(f.chainedFrom !== undefined ? [{ chain: f.chainedFrom }] : [])];
    };
    const inSrc = (i: number, j: number, want: FrameMedia | undefined): Src | undefined => {
      const r = refs(i)[j];
      if (!r) {
        const s = open(want ?? "video");
        if (!s) note("error", `${fs[i].name} has an input with nothing to connect.`);
        return s;
      }
      if ("chain" in r) return outSrc(r.chain, fs[r.chain].outLabels.length);
      const p = producer.get(r.label);
      if (p) return outSrc(p.f, p.k);
      if (/^\d+(:|$)/.test(r.label)) {
        const res = resolveInputSpec(r.label);
        const s = res?.streams[0];
        if (!res || !s) return undefined;
        usedByComplex.add(`${res.input}:${s.index}`);
        return frameSrc(res.input, s);
      }
      note("error", `Nothing produces the label [${r.label}].`);
      return undefined;
    };

    // wires into every filter node
    fs.forEach((f, i) => {
      if (kind[i] !== "node") return;
      const pads = padsOf(i).inputs;
      if (refs(i).length > pads.length) note("error", `${f.name} gets more inputs than it has.`);
      pads.forEach((pad, j) => {
        const want = pad.type.media === "audio" ? "audio" : "video";
        const s = inSrc(i, j, want);
        if (!s) return;
        if (s.media !== want) {
          note("error", `${f.name} takes ${want} on input ${j + 1}, but gets ${s.media}.`);
          return;
        }
        link(s.node, s.pad, nodeOf[i]!, pad.id);
      });
    });

    // what leaves the graph
    const labeled = new Map<string, Src | undefined>();
    const unlabeled: Src[] = [];
    fs.forEach((f, i) => {
      if (kind[i] === "sink") return;
      const n = kind[i] === "pass" ? (f.name.endsWith("split") ? Number(f.args[0]?.value ?? 2) || 2 : 1) : padsOf(i).outputs.length;
      for (let k = 0; k < n; k++) {
        const label = f.outLabels[k];
        if (label !== undefined) {
          if (!consumed.has(label)) labeled.set(label, outSrc(i, k));
        } else if (!(k === f.outLabels.length && chainedTo.has(i))) {
          const s = outSrc(i, k);
          if (s) unlabeled.push(s);
        }
      }
    });
    return { labeled, unlabeled };
  };

  const complexLabels = new Map<string, Src | undefined>();
  const complexUnlabeled: Src[] = [];
  for (const text of cmd.filterComplex) {
    let fg: Filtergraph;
    try {
      fg = parseFiltergraph(text);
    } catch (e) {
      note("error", `The filtergraph can't be read: ${(e as Error).message}`);
      continue;
    }
    const r = addFiltergraph(fg, (media) => {
      // like ffmpeg: the first input stream of that media not used yet
      for (let k = 0; k < inputs.length; k++) {
        for (const s of inputs[k].streams ?? []) {
          if (s.codec_type !== media || usedByComplex.has(`${k}:${s.index}`)) continue;
          usedByComplex.add(`${k}:${s.index}`);
          return frameSrc(k, s);
        }
      }
      return undefined;
    });
    for (const [l, s] of r.labeled) complexLabels.set(l, s);
    complexUnlabeled.push(...r.unlabeled);
  }
  const mappedLabels = new Set<string>();

  // ---------------------------------------------------------------- outputs
  const caps = ctx.caps;
  const hasEncoder = (name: string) => !caps || caps.encoders.some((e) => e.name === name);
  const firstInputDir = cmd.inputs.map((i) => splitPath(i.path).dir).find(Boolean);

  cmd.outputs.forEach((out, outIdx) => {
    const opts = out.opts;
    const get = (name: string) => opts.filter((o) => o.name === name);
    const has = (name: string) => opts.some((o) => o.name === name);
    let path = out.path;
    if (path !== "-" && !splitPath(path).dir && !/^[a-z]+:/i.test(path) && firstInputDir) {
      path = `${firstInputDir}${path}`;
      note("info", `${out.path} is written next to the input: ${path}.`);
    }
    if (path === "-" || /^pipe:/.test(path)) note("warning", `Output ${out.path} writes to a pipe; set a file name.`);
    const mux: MuxerNodeData = newMuxerData(path);
    mux.faststart = false;
    if (cmd.overwrite === false) mux.overwrite = false;
    const fmtOpt = get("f").pop()?.value;
    if (fmtOpt) mux.format = fmtOpt;
    const format = fmtOpt ?? EXT_FORMAT[extensionOf(path)];
    for (const o of get("movflags")) {
      const flags = (o.value ?? "").split(/(?=[+-])/).map((f) => f.replace(/^\+/, "")).filter(Boolean);
      if (flags.includes("faststart")) mux.faststart = true;
      const other = flags.filter((f) => f !== "faststart");
      if (other.length) note("warning", `-movflags ${other.join("+")} is not imported.`);
    }
    if (has("shortest")) mux.shortest = true;
    for (const o of opts) if (UNSUPPORTED_FILE.test(o.name)) note("warning", `${o.flag}${o.value !== undefined ? ` ${o.value}` : ""} is not imported.`);
    // output seeking: the Input's own -ss / -t do the same, faster
    for (const name of ["ss", "t", "to"] as const) {
      for (const o of get(name)) {
        const input = inputs.length === 1 ? nodes.find((n) => n.id === inputs[0].id && n.data.kind === "input") : undefined;
        const opt = input?.data.kind === "input" ? input.data.options : undefined;
        if (opt && name !== "to" && !opt[name] && o.value) {
          opt[name] = o.value;
          note("info", `Output ${o.flag} ${o.value} became an input option.`);
        } else note("warning", `Output ${o.flag} ${o.value ?? ""} is not imported.`);
      }
    }

    // ---- which streams, in order
    type Picked = { kind: "input"; input: number; stream: StreamInfo } | { kind: "filter"; src: Src };
    const picked: Picked[] = [];
    const maps = get("map");
    if (maps.length) {
      for (const m of maps) {
        const v = m.value ?? "";
        if (v.startsWith("-")) {
          // negative map: take matching streams out again
          const res = resolveInputSpec(v.slice(1));
          if (!res) continue;
          for (const s of res.streams) {
            const at = picked.findIndex((p) => p.kind === "input" && p.input === res.input && p.stream.index === s.index);
            if (at >= 0) picked.splice(at, 1);
          }
          continue;
        }
        const label = /^\[(.+)\]$/.exec(v)?.[1];
        if (label) {
          if (!complexLabels.has(label)) {
            note("error", `-map [${label}]: no filtergraph output has that label.`);
            continue;
          }
          mappedLabels.add(label);
          const s = complexLabels.get(label);
          if (s) picked.push({ kind: "filter", src: s });
          continue;
        }
        const res = resolveInputSpec(v);
        if (res) for (const s of res.streams) picked.push({ kind: "input", input: res.input, stream: s });
      }
    } else {
      // ffmpeg's automatic choice
      const covered = new Set<string>();
      if (outIdx === 0) {
        for (const s of complexUnlabeled) {
          picked.push({ kind: "filter", src: s });
          covered.add(s.media);
        }
      }
      const all = inputs.flatMap((inp, k) => (inp.streams ?? []).map((stream) => ({ input: k, stream })));
      const codecs = FORMAT_CODECS[format ?? ""] ?? {};
      const forcedCodec = (letter: string) => opts.filter((o) => o.name === "c" && (o.spec === "" || o.spec === letter)).pop()?.value;
      const want = (media: EncoderMedia, letter: string, disabled: string) =>
        !has(disabled) && !covered.has(media) && (!!forcedCodec(letter) || !!codecs[media]?.length || (format === "image2" && media === "video"));
      if (want("video", "v", "vn")) {
        const v = all.filter((x) => x.stream.codec_type === "video" && !x.stream.disposition?.attached_pic);
        const best = v.reduce<(typeof v)[number] | undefined>((b, x) => (!b || pixels(x.stream) > pixels(b.stream) ? x : b), undefined);
        if (best) picked.push({ kind: "input", ...best });
      }
      if (want("audio", "a", "an")) {
        const a = all.filter((x) => x.stream.codec_type === "audio");
        const best = a.reduce<(typeof a)[number] | undefined>((b, x) => (!b || (x.stream.channels ?? 0) > (b.stream.channels ?? 0) ? x : b), undefined);
        if (best) picked.push({ kind: "input", ...best });
      }
      if (want("subtitle", "s", "sn")) {
        const copy = forcedCodec("s") === "copy";
        const s = all.find((x) => x.stream.codec_type === "subtitle" && (copy || TEXT_SUBS.has(x.stream.codec_name ?? "")));
        if (s) picked.push({ kind: "input", ...s });
      }
      if (picked.length) note("info", `${out.path}: no -map, so ffmpeg's own stream choice was used.`);
    }
    if (!picked.length) note("error", `${out.path} gets no streams.`);

    // ---- one slot per stream
    const counters: Record<string, number> = {};
    const slots: MuxSlot[] = [];
    const muxId = newId("muxer");
    trace.outputs.push(muxId);
    const encoded: { params: EncoderParamsNodeData; media: EncoderMedia; os: OutStream; codec: string; schema: ReturnType<typeof getEncoderSchema> }[] = [];
    const matches = (o: RawOpt, os: OutStream) => {
      const m = specMatches(o.spec, os);
      if (m === undefined) note("warning", `The stream specifier in ${o.flag} is not supported.`);
      return !!m;
    };
    picked.forEach((p, i) => {
      const media = p.kind === "input" ? p.stream.codec_type : p.src.media;
      const os: OutStream = { media, k: (counters[media] = (counters[media] ?? -1) + 1), i };
      const slot: MuxSlot = { id: `s${i}`, language: "", title: "", disposition: "", tag: "" };
      for (const o of get("metadata")) {
        const m = /^s(?::(.*))?$/.exec(o.spec);
        if (!m || !matches({ ...o, spec: m[1] ?? "" }, os)) continue;
        const [key, ...rest] = (o.value ?? "").split("=");
        const value = rest.join("=");
        if (key === "language") slot.language = value;
        else if (key === "title") slot.title = value;
        else note("warning", `${o.flag} ${o.value} is not imported.`);
      }
      for (const o of get("disposition")) if (matches(o, os)) slot.disposition = o.value ?? "";
      for (const o of get("tag")) if (matches(o, os)) slot.tag = o.value ?? "";
      slots.push(slot);

      const codec = get("c").filter((o) => matches(o, os)).pop()?.value;
      const simple = get("filter").filter((o) => matches(o, os)).pop()?.value;
      if (media !== "video" && media !== "audio" && media !== "subtitle") {
        if (codec === "copy" && p.kind === "input") link(inputs[p.input].id, packetsPadId(p.stream.index), muxId, slot.id);
        else note("warning", `${media} streams can only be copied (-c copy).`);
        return;
      }
      if (codec === "copy") {
        if (p.kind === "filter") note("error", "Filtered streams can't be copied; they need an encoder.");
        else {
          if (simple) note("warning", `${simple}: a copied stream can't be filtered.`);
          link(inputs[p.input].id, packetsPadId(p.stream.index), muxId, slot.id);
        }
        return;
      }
      let frames: Src | undefined = p.kind === "input" ? frameSrc(p.input, p.stream) : p.src;
      if (simple && frames) {
        if (p.kind === "filter") note("error", "A stream from -filter_complex can't also have -vf / -af.");
        else if (media === "subtitle") note("warning", "Subtitles can't be filtered.");
        else {
          try {
            const start = frames;
            const r = addFiltergraph(parseFiltergraph(simple), () => start);
            if (r.unlabeled.length !== 1 || r.labeled.size) note("error", `-${media === "video" ? "vf" : "af"} must have one output.`);
            frames = r.unlabeled[0];
          } catch (e) {
            note("error", `The filter ${simple} can't be read: ${(e as Error).message}`);
            frames = undefined;
          }
        }
      }
      // the encoder
      let name = codec;
      if (!name) {
        const ext = extensionOf(path);
        const choices = format === "image2" ? [IMAGE_ENCODER[ext]].filter(Boolean) : (FORMAT_CODECS[format ?? ""]?.[media] ?? []);
        name = choices.find(hasEncoder) ?? choices[0];
        if (name) note("info", `${out.path}: no -c:${MEDIA_LETTER[media]}, so ffmpeg's default ${name} is used.`);
        else {
          name = newEncoderParamsData(media).codec;
          note("warning", `${out.path}: no encoder given for ${media}; ${name} was picked.`);
        }
      }
      if (caps && !hasEncoder(name)) note("warning", `Your ffmpeg has no encoder "${name}".`);
      const params = newEncoderParamsData(media, name);
      const pid = add(params);
      const enc = add(newEncoderData(media));
      link(pid, PARAMS_PAD, enc, PARAMS_PAD);
      if (frames) link(frames.node, frames.pad, enc, "in");
      link(enc, "out", muxId, slot.id);
      encoded.push({ params, media, os, codec: name, schema: getEncoderSchema(name, media) });
    });

    // ---- image outputs: one still or a numbered sequence
    const frames = get("frames");
    if (format === "image2") {
      const one = frames.find((o) => (o.spec === "v" || o.spec === "v:0" || o.spec === "") && o.value === "1");
      const update = get("update").pop()?.value === "1";
      if (one && (update || !isSequencePattern(path))) {
        mux.singleImage = true;
        frames.splice(frames.indexOf(one), 1);
      }
      const start = get("start_number").pop()?.value;
      if (start) mux.startNumber = start;
    }

    // ---- encoder options
    const perStream = new Map<(typeof encoded)[number], { name: string; value: string; flag: string }[]>();
    for (const e of encoded) perStream.set(e, []);
    const encoderOpts = opts.filter((o) => !FILE_OPTS.has(o.name) && !UNSUPPORTED_FILE.test(o.name) && o.value !== undefined);
    for (const o of [...encoderOpts, ...frames]) {
      if (o.spec) {
        const targets = encoded.filter((e) => matches(o, e.os));
        if (!targets.length) note("warning", `${o.flag} ${o.value} matches no encoded stream.`);
        for (const e of targets) perStream.get(e)!.push({ name: o.name, value: o.value!, flag: o.flag });
        continue;
      }
      // no specifier: ffmpeg gives it to every stream; here only to those it is meant for
      let targets = encoded.filter((e) => e.schema.params.some((p) => p.flag === o.name));
      if (!targets.length) {
        const media = VIDEO_ONLY.has(o.name) ? "video" : AUDIO_ONLY.has(o.name) ? "audio" : undefined;
        const t = (media ? encoded.filter((e) => e.media === media) : encoded.filter((e) => e.media === "video"))[0] ?? (media ? undefined : encoded[0]);
        targets = t ? [t] : [];
      }
      if (!targets.length) note("warning", `${o.flag} ${o.value} matches no encoded stream.`);
      for (const e of targets) perStream.get(e)!.push({ name: o.name, value: o.value!, flag: o.flag });
    }
    for (const [e, list] of perStream) {
      const r = encoderSettings(e.codec, e.media, list);
      e.params.params = r.params;
      e.params.extra = r.extra;
      for (const n of r.notes) note(n.level, n.text);
    }

    for (const o of get("metadata")) {
      if (o.spec && o.spec !== "g") {
        if (!/^s/.test(o.spec)) note("warning", `${o.flag} ${o.value} is not imported.`);
        continue;
      }
      const [key, ...rest] = (o.value ?? "").split("=");
      mux.metadata.push({ key, value: rest.join("=") });
    }

    mux.slots = slots;
    mux.nextSlot = slots.length;
    nodes.push({ id: muxId, position: { x: 0, y: 0 }, data: normalizeMuxerSlots(mux, muxId, edges) ?? mux });
  });

  for (const [label] of complexLabels) {
    if (!mappedLabels.has(label)) note("warning", `The filtergraph output [${label}] is not mapped to an output.`);
  }

  trace.inputs = inputs.map((i) => i.id);
  dropRepeatedSar(nodes, edges);
  if (!ctx.separateParams) shareEncoderParams(nodes, edges);
  layout(nodes, edges, ctx.existing);
  return { graph: { nodes, edges }, notes, reused, trace };
}

/** Nodes that set the pixel aspect ratio back to their input's, with a setsar of their own. */
const KEEPS_SAR = new Set(["crop_vulkan", "pad_vulkan", "pad_cuda"]);

/** Removes the Set aspect ratio nodes that only repeat what the GPU crop or pad in front of them writes. */
function dropRepeatedSar(nodes: GNode[], edges: GEdge[]) {
  const neg = negotiate({ nodes, edges });
  for (const n of [...nodes]) {
    if (n.data.kind !== "filter" || n.data.defId !== "setsar") continue;
    const into = edges.find((e) => e.target === n.id);
    const src = into && nodes.find((x) => x.id === into.source);
    if (!into || src?.data.kind !== "filter" || !KEEPS_SAR.has(src.data.defId)) continue;
    const before = edges.find((e) => e.target === src.id);
    const f = before && neg.padFormat(before.source, before.sourceHandle ?? "");
    if (f?.media !== "video") continue;
    if (filterText(FILTERS_BY_ID.setsar, n.data.params) !== `setsar=${ratioText(f.sar ?? 1)}` && filterText(FILTERS_BY_ID.setsar, n.data.params) !== `setsar=r=${ratioText(f.sar ?? 1)}`) continue;
    for (const e of edges) if (e.source === n.id) Object.assign(e, { source: into.source, sourceHandle: into.sourceHandle });
    edges.splice(edges.indexOf(into), 1);
    nodes.splice(nodes.indexOf(n), 1);
  }
}

/** Encoders with the same settings get one parameters node, like the wizard builds them. */
function shareEncoderParams(nodes: GNode[], edges: GEdge[]) {
  const first = new Map<string, string>();
  const gone = new Set<string>();
  for (const n of nodes) {
    if (n.data.kind !== "encparams") continue;
    const { media, codec, params, extra } = n.data;
    const key = JSON.stringify([media, codec, Object.entries(params).sort(([a], [b]) => a.localeCompare(b)), extra]);
    const keep = first.get(key);
    if (!keep) {
      first.set(key, n.id);
      continue;
    }
    gone.add(n.id);
    for (const e of edges) {
      if (e.source !== n.id) continue;
      e.source = keep;
      e.id = `e-${keep}.${e.sourceHandle}-${e.target}.${e.targetHandle}`;
    }
  }
  for (let i = nodes.length - 1; i >= 0; i--) if (gone.has(nodes[i].id)) nodes.splice(i, 1);
}

// ---------------------------------------------------------------- encoder settings

/** Every combination of an encoder's UI-only choices (rate control …), the defaults first. */
function uiChoices(params: EncoderParamDef[]): ParamValues[] {
  let combos: ParamValues[] = [{}];
  for (const p of params) {
    if (p.flag || p.type !== "enum" || !p.options?.length) continue;
    const values = [p.default, ...p.options.map((o) => o.value).filter((v) => v !== p.default)];
    combos = combos.flatMap((c) => values.map((v) => ({ ...c, [p.name]: v })));
  }
  return combos.slice(0, 64);
}

const argPairs = (args: string[]) => {
  const out: { name: string; value: string }[] = [];
  for (let i = 0; i + 1 < args.length; i += 2) out.push({ name: args[i].replace(/^-/, "").replace(/:.*$/, ""), value: args[i + 1] });
  return out;
};

/**
 * Encoder options → a parameters node's params and extra options. Of the UI choices (rate
 * control …) the one that writes most of the given options back wins; what no param holds
 * becomes an extra option.
 */
export function encoderSettings(
  codec: string,
  media: EncoderMedia,
  opts: { name: string; value: string; flag?: string }[],
): { params: ParamValues; extra: { key: string; value: string }[]; notes: ImportNote[] } {
  const schema = getEncoderSchema(codec, media);
  let best: { score: number; params: ParamValues; rest: typeof opts; added: { name: string; value: string }[] } | undefined;
  for (const combo of uiChoices(schema.params)) {
    const params: ParamValues = { ...withDefaults(schema, {}), ...combo };
    const rest: typeof opts = [];
    for (const o of opts) {
      const p = schema.params.find((x) => x.flag === o.name && isParamVisible(x, params));
      const v = p && coerce(p, o.value);
      if (p && v !== undefined) params[p.name] = v;
      else rest.push(o);
    }
    const written = argPairs(encoderArgs({ kind: "encoder", media, codec, params, extra: [] }, "x").slice(2));
    // options the derived rules already write (CBR's -minrate / -maxrate) need no extra
    const left = rest.filter((o) => !written.some((w) => w.name === o.name && sameValue(w.value, o.value)));
    const added = written.filter((w) => !opts.some((o) => o.name === w.name && sameValue(w.value, o.value)));
    const score = (opts.length - left.length) * 10 - added.length;
    if (!best || score > best.score) best = { score, params, rest: left, added };
  }
  const b = best!;
  const notes: ImportNote[] = b.added.map((a) => ({ level: "info" as const, text: `${codec}: the parameters node adds -${a.name} ${a.value} (its default).` }));
  return { params: b.params, extra: b.rest.map((o) => ({ key: o.name, value: o.value })), notes };
}

// ---------------------------------------------------------------- layout

const COL = { input: 0, firstFilter: 330, filterStep: 250, paramsGap: 330, encoderGap: 290, outputGap: 290 };
const ROW = { encoded: 300, copied: 150, paramsAbove: 130, minGap: 130 };

/** Columns by depth from the Inputs, a row per output stream; then the block goes below the existing graph. */
function layout(nodes: GNode[], edges: GEdge[], existing?: Graph) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const into = (id: string) => edges.filter((e) => e.target === id && e.targetHandle !== PARAMS_PAD);
  const depth = new Map<string, number>();
  const depthOf = (id: string, seen = new Set<string>()): number => {
    if (depth.has(id)) return depth.get(id)!;
    const n = byId.get(id);
    if (!n || n.data.kind !== "filter" || seen.has(id)) return 0;
    seen.add(id);
    const d = 1 + Math.max(0, ...into(id).map((e) => depthOf(e.source, seen)));
    depth.set(id, d);
    return d;
  };
  const filters = nodes.filter((n) => n.data.kind === "filter");
  const maxDepth = Math.max(0, ...filters.map((n) => depthOf(n.id)));
  const filtersEnd = maxDepth ? COL.firstFilter + (maxDepth - 1) * COL.filterStep : COL.input;
  const paramsX = filtersEnd + COL.paramsGap;
  const encX = paramsX + COL.encoderGap;
  const outX = encX + COL.outputGap;

  const placed = new Map<string, { x: number; y: number }>();
  const taken: { x: number; y: number }[] = [];
  const put = (id: string, x: number, y: number) => {
    if (placed.has(id) || !byId.has(id)) return;
    let yy = y;
    while (taken.some((t) => t.x === x && Math.abs(t.y - yy) < ROW.minGap)) yy += ROW.minGap;
    taken.push({ x, y: yy });
    placed.set(id, { x, y: yy });
  };
  // upstream of an encoder: filters by depth, the Input at the left
  const placeUp = (id: string, y: number) => {
    for (const e of into(id)) {
      const n = byId.get(e.source);
      if (!n || placed.has(n.id)) continue;
      if (n.data.kind === "filter") {
        put(n.id, COL.firstFilter + (depthOf(n.id) - 1) * COL.filterStep, y);
        placeUp(n.id, placed.get(n.id)!.y);
      } else if (n.data.kind === "input") put(n.id, COL.input, y);
    }
  };
  let y = 0;
  for (const m of nodes.filter((n) => n.data.kind === "muxer") as GNode<MuxerNodeData>[]) {
    const top = y;
    for (const slot of m.data.slots) {
      const e = edges.find((x) => x.target === m.id && x.targetHandle === slot.id);
      const src = e && byId.get(e.source);
      if (!e) continue;
      if (src?.data.kind === "encoder") {
        const p = edges.find((x) => x.target === src.id && x.targetHandle === PARAMS_PAD);
        if (p) put(p.source, paramsX, y);
        const ey = y + ROW.paramsAbove;
        put(src.id, encX, ey);
        placeUp(src.id, ey);
        y += ROW.encoded;
      } else {
        if (src) put(src.id, COL.input, y);
        y += ROW.copied;
      }
    }
    put(m.id, outX, top + (y - top) / 2 - 60);
  }
  // whatever no Output reaches (dangling filters, unused Inputs)
  for (const n of nodes) {
    if (placed.has(n.id)) continue;
    put(n.id, n.data.kind === "filter" ? COL.firstFilter + (depthOf(n.id) - 1) * COL.filterStep : COL.input, y);
    y += ROW.copied;
  }

  let dx = 0;
  let dy = 0;
  if (existing?.nodes.length) {
    dx = Math.min(...existing.nodes.map((n) => n.position.x));
    dy = Math.max(...existing.nodes.map((n) => n.position.y)) + 320;
  }
  for (const n of nodes) {
    const p = placed.get(n.id) ?? { x: 0, y: 0 };
    n.position = { x: Math.round(p.x + dx), y: Math.round(p.y + dy) };
  }
}

/** Parses one filtergraph text into filters only (for the dialog's preview of what will be added). */
function parsedFilters(text: string): FgFilter[] {
  try {
    return parseFiltergraph(text).filters;
  } catch {
    return [];
  }
}

export function filterNames(text: string): string[] {
  return parsedFilters(text).map((f) => f.name);
}

const commandFiltergraphs = (cmd: ParsedCommand) => [
  ...cmd.filterComplex,
  ...cmd.outputs.flatMap((o) => o.opts.filter((x) => x.name === "filter" && x.value).map((x) => x.value!)),
];

/** Filter names of every filtergraph in a command, for fetching their help first. */
export function commandFilterNames(cmd: ParsedCommand): string[] {
  return [...new Set(commandFiltergraphs(cmd).flatMap(filterNames))];
}

/** Whether filters carry "@" names, as in a command from "Copy for AI". */
export function hasInstanceNames(cmd: ParsedCommand): boolean {
  return commandFiltergraphs(cmd).some((t) => parsedFilters(t).some((f) => f.instance));
}
