// Core data model shared by the editor, serializer and validator.

export type Media = "video" | "audio" | "subtitle" | "data" | "attachment";
/**
 * frames = decoded (what filters consume/produce); packets = encoded (what encoders produce, muxers consume);
 * params = encoder settings; streams = all streams of an Input, for Stream Selector nodes.
 */
export type Domain = "frames" | "packets" | "params" | "streams";

export interface PadType {
  domain: Domain;
  /** "any" is only used by muxer slots, which accept packets of every media type. */
  media: Media | "any";
}

export interface PadDef {
  id: string;
  label: string;
  type: PadType;
  /** Short format hint shown next to the pad (e.g. "h264 1920×1080"). */
  hint?: string;
  /** Small icon next to the label; "packets" marks an Input's stream-copy pads. */
  icon?: "packets";
}

export type ParamValue = string | number | boolean;
export type ParamValues = Record<string, ParamValue>;

/** "file" is a path string with a Browse… button; filters escape it for the filtergraph. */
export type ParamType = "int" | "float" | "string" | "bool" | "enum" | "file";

export interface ParamDef {
  name: string;
  label?: string;
  type: ParamType;
  default: ParamValue;
  options?: { value: string; label?: string }[];
  min?: number;
  max?: number;
  step?: number;
  description?: string;
  /** Hidden (and not serialized) unless this returns true. */
  visibleIf?: (values: ParamValues) => boolean;
  /** Shown on the node face, not only in the inspector. */
  face?: boolean;
  /** For type "file": open-dialog filters. */
  fileFilters?: { name: string; extensions: string[] }[];
  /** Placeholder text for string/file inputs. */
  placeholder?: string;
}

export interface KeyValue {
  key: string;
  value: string;
}

// ---------------------------------------------------------------- ffprobe

export interface StreamInfo {
  index: number;
  codec_type: Media;
  codec_name?: string;
  profile?: string;
  width?: number;
  height?: number;
  pix_fmt?: string;
  /** Pixel aspect ratio, e.g. "64:45"; "0:1" or missing when unknown. */
  sample_aspect_ratio?: string;
  /** ffprobe field order: progressive, tt, bb, tb, bt. */
  field_order?: string;
  r_frame_rate?: string;
  avg_frame_rate?: string;
  sample_rate?: string;
  channels?: number;
  channel_layout?: string;
  bit_rate?: string;
  color_transfer?: string;
  duration?: string;
  tags?: Record<string, string>;
  disposition?: Record<string, number>;
}

export interface ProbeResult {
  streams: StreamInfo[];
  format: { filename?: string; format_name?: string; duration?: string; bit_rate?: string; tags?: Record<string, string> };
}

// ---------------------------------------------------------------- node data

/** A numbered image sequence found next to a picked file (see model/sequence.ts). */
export interface SequenceInfo {
  /** ffmpeg image2 file name pattern, e.g. `shot_%04d.exr` (no folder). */
  pattern: string;
  first: number;
  last: number;
  /** Files found between first and last. */
  count: number;
  /** First missing frame numbers (capped). */
  missing: number[];
  missingCount: number;
}


export interface InputOptions {
  ss: string;
  t: string;
  hwaccel: string;
  /** -hwaccel_device: GPU index for cuda/d3d11va (vulkan: in Vulkan's order), device path for vaapi. "" = default. */
  hwaccel_device: string;
  /** cuda / vulkan only: "auto" keeps decoded frames in GPU memory when every consumer can take them. */
  gpuFrames: "auto" | "off";
  threads: string;
  r: string;
  /** Image sequence (image2 demuxer) options; "" = ffmpeg default. */
  framerate: string;
  start_number: string;
  start_number_range: string;
  /** "" | "sequence" | "glob" | "none" */
  pattern_type: string;
  /** "1" repeats the images forever (image2 -loop). */
  loop: string;
  /** EXR decoder -layer: channel prefix to read, e.g. "diffuse" for diffuse.R/G/B. "" = the unprefixed R G B A. */
  exr_layer: string;
}

export interface InputNodeData {
  kind: "input";
  path: string;
  probe?: ProbeResult;
  /** The path `probe` was read from; differs from `path` until a new probe arrives. */
  probedPath?: string;
  probeError?: string;
  probing?: boolean;
  options: InputOptions;
  /** Last detected image sequence for this path (shown in the Inspector, checked by validation). */
  sequence?: SequenceInfo;
  /** Node-face UI state: which collapsible pad groups are open. Ignored by serializer/validation. */
  ui?: { packets?: boolean; subtitles?: boolean; other?: boolean };
  /** Batch: more files to run the graph on (paths and `*` / `?` / `**` patterns). `path` is the one shown. */
  batch?: InputBatch;
  /** Set by batch GPU lanes only: the CUDA device for uploads when the Input is decoded on the CPU. */
  uploadGpu?: string;
  [k: string]: unknown;
}

export interface InputBatch {
  items: string[];
}

export interface FilterNodeData {
  kind: "filter";
  defId: string;
  params: ParamValues;
  /** Only for defId "generic": which ffmpeg filter, and its parsed `-h filter=` text. */
  generic?: GenericFilterSpec;
  /** Only for defId "letterbox": state of the bar detection. */
  letterbox?: LetterboxState;
  [k: string]: unknown;
}

// ---------------------------------------------------------------- generic filters

export type PadMedia = "video" | "audio";

/** Pads of one side in `ffmpeg -h filter=X`. */
export type HelpPads = { kind: "static"; pads: { name: string; media: PadMedia }[] } | { kind: "dynamic" } | { kind: "none" };

export interface HelpOption {
  name: string;
  /** ffmpeg option type: int, int64, float, double, boolean, string, flags, duration, color, ... */
  type: string;
  description: string;
  default?: string;
  min?: number;
  max?: number;
  /** Named constants (enum values for int options, bits for flags). */
  consts: { name: string; value: string; description: string }[];
  /** Short names with the same meaning ("a" for "angle"). */
  aliases: string[];
}

export interface FilterHelp {
  description: string;
  inputs: HelpPads;
  outputs: HelpPads;
  options: HelpOption[];
  /** Supports the generic `enable` timeline option. */
  timeline: boolean;
}

export interface GenericFilterSpec {
  name: string;
  /** From `ffmpeg -filters`, e.g. "VV->V". */
  io: string;
  description: string;
  help?: FilterHelp;
  error?: string;
}

/** What the last letterbox detection ran on, and how it went. */
export interface LetterboxState {
  running?: boolean;
  error?: string;
  /** Input file and frame size the bars were measured on (older projects: height only). */
  path?: string;
  width?: number;
  height?: number;
  usable?: number;
  sampled?: number;
  warning?: string;
}

export interface LetterboxResult {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
  usable: number;
  sampled: number;
  warning?: string | null;
}

export interface LetterboxOptions {
  samples: number;
  startFrac: number;
  endFrac: number;
  blackLevel: number;
  rowContentFrac: number;
  darkFrameMean: number;
}

export type EncoderMedia = "video" | "audio" | "subtitle";

/** Codec and options of an encode; held by an encoder parameters node. */
export interface EncoderSettings {
  codec: string;
  params: ParamValues;
  /** Free-form extra options, emitted as -key:spec value. */
  extra: KeyValue[];
}

/** Settings shared by every encoder wired to its "parameters" output. */
export interface EncoderParamsNodeData extends EncoderSettings {
  kind: "encparams";
  media: EncoderMedia;
  [k: string]: unknown;
}

/** Encodes frames into packets with the settings from its "parameters" input. */
export interface EncoderNodeData {
  kind: "encoder";
  media: EncoderMedia;
  [k: string]: unknown;
}

/** An encoder with the settings of its parameters node (see resolveEncoders in model/encoders). */
export interface ResolvedEncoderData extends EncoderNodeData, EncoderSettings {
  paramsId?: string;
  /** No parameters node is connected (codec/params are then the media defaults). */
  missingParams?: boolean;
}

export interface MuxSlot {
  id: string;
  language: string;
  title: string;
  /** "", "default", "forced", "default+forced", "0" (clear) */
  disposition: string;
  tag: string;
}

/** An Output's automatic file name (see model/outputName.ts). */
export interface AutoName {
  /** Target folder; "" = the Input's folder. */
  dir: string;
  prefix: string;
  suffix: string;
  /** Extension without the dot; "" = mkv with video, else the Input's. */
  ext: string;
}

export interface MuxerNodeData {
  kind: "muxer";
  /** The manual path; kept while autoName is on. */
  path: string;
  /** Name the file after the Input of the first stream instead of `path`. */
  autoName?: AutoName;
  /** "auto" = infer from extension, otherwise an ffmpeg muxer name. */
  format: string;
  faststart: boolean;
  /** -shortest: stop when the shortest stream ends (e.g. a looped image with audio). */
  shortest?: boolean;
  /** false: never replace an existing file (a run asks, a batch skips the file). Unset = overwrite. */
  overwrite?: boolean;
  /** false: a job writes the final file directly. Unset = write `<name>.part.<ext>` and rename it on success (model/partFile.ts). */
  partFile?: boolean;
  /** Give the written file the modified / created dates of the source file (the Input behind slot #0, see `dateSourcePath`). */
  keepDates?: boolean;
  /** Left out of the command, together with nodes that only feed it (see model/active.ts). */
  disabled?: boolean;
  /** Image sequences: number of the first file (-start_number); "" = 1. */
  startNumber?: string;
  /** Image outputs: write one still (-frames:v 1 -update 1) instead of a numbered sequence. */
  singleImage?: boolean;
  metadata: KeyValue[];
  /** Ordered input slots; order = output stream order. Always ends with one unconnected spare. */
  slots: MuxSlot[];
  nextSlot: number;
  [k: string]: unknown;
}

/** Shows one frame of the graph at its pad, rendered by ffmpeg (see serializer/preview.ts). */
export interface PreviewNodeData {
  kind: "preview";
  /** Where to grab the frame, -ss syntax ("00:03:45", "55"); "" = first frame. Added to each Input's own -ss. */
  time: string;
  /** Re-render when the command changes. */
  auto: boolean;
  [k: string]: unknown;
}

/**
 * Adds HDR10+ dynamic metadata to an HEVC or AV1 stream (see serializer/hdr10plus.ts).
 * Packets pass through; the "frames" pad is what gets measured, normally the encoder's input.
 */
export interface Hdr10PlusNodeData {
  kind: "hdr10plus";
  /** "analyse": measure the frames on the "frames" pad; "json": use an existing metadata file. */
  source: "analyse" | "json";
  /** HDR10+ JSON (hdr10plus_tool / Resolve format) for source "json". */
  jsonPath: string;
  /** Frames are scaled down to this width for the analysis. */
  analysisWidth: number;
  /** "auto" (detect black bars), "none", or "W:H:X:Y" in pixels of the frames pad. */
  crop: string;
  cropSamples: number;
  /** 10-bit luma above black (64) that still counts as black, for the bar detection. */
  blackLevel: number;
  sceneThreshold: number;
  sceneRatio: number;
  minSceneLen: number;
  /** One set of values per frame instead of per scene. */
  perFrame: boolean;
  /** "hdr10plus": HDR10+ LLC slot convention; "plain": literal percentiles. */
  percentiles: "hdr10plus" | "plain";
  /** Keep the measured metadata next to the output file (<output name>.hdr10plus.json). */
  saveJson: boolean;
  [k: string]: unknown;
}

/**
 * Picks one stream of the Input wired to its "src" pad by rule, so the graph survives a new
 * Input file (see model/selectors.ts). Its frames/packets pads stand for the picked stream.
 */
export interface SelectorNodeData {
  kind: "selector";
  media: EncoderMedia;
  /** Languages in preference order, e.g. "eng, ger"; "" = any. */
  languages: string;
  /** Audio: fewest channels a stream must have; 0 = any. */
  minChannels: number;
  /**
   * Audio: channel count to rank by. 0 = most channels first; N = exactly N first, then more
   * (fewest extra first, they can be downmixed), then fewer.
   */
  targetChannels: number;
  /** Skip commentary and audio description (disposition or "commentary" in the title). */
  skipCommentary: boolean;
  /** Skip streams whose title matches this regular expression (case-insensitive). */
  excludeTitle: string;
  /** Subtitles: forced and SDH (hearing impaired) streams. */
  forced: "any" | "skip" | "only";
  hearingImpaired: "any" | "skip" | "only";
  /**
   * "one": the nth best match. "language": the best match per language (in the order of
   * `languages`; empty = every language in the file). "all": every match, best first.
   * Several picks repeat what the selector feeds once per stream (see resolveSelectors).
   */
  take?: "one" | "language" | "all";
  /** "language" / "all": at most this many streams; 0 = no limit. */
  max?: number;
  /** take "one": 0 = the best match, 1 = the second best, … */
  nth: number;
  /** No match is an error; otherwise the stream and what only it feeds are left out. */
  required: boolean;
  [k: string]: unknown;
}

export type NodeData =
  | InputNodeData
  | SelectorNodeData
  | FilterNodeData
  | EncoderParamsNodeData
  | EncoderNodeData
  | MuxerNodeData
  | PreviewNodeData
  | Hdr10PlusNodeData;
export type NodeKind = NodeData["kind"];

/** Minimal graph shape: structurally compatible with React Flow nodes/edges. */
export interface GNode<D extends NodeData = NodeData> {
  id: string;
  type?: string;
  position: { x: number; y: number };
  data: D;
}

export interface GEdge {
  id: string;
  source: string;
  sourceHandle?: string | null;
  target: string;
  targetHandle?: string | null;
}

export interface Graph {
  nodes: GNode[];
  edges: GEdge[];
}

export const PROJECT_VERSION = 1;

export interface ProjectFile extends Graph {
  version: number;
  /** "ffmpeg-node-gui" in files saved before the rename. */
  app: "ffmpegnodes" | "ffmpeg-node-gui";
}

// ---------------------------------------------------------------- capabilities

export interface Capabilities {
  version: string;
  /** codec = libavcodec codec id produced, from "(codec x)" in `ffmpeg -encoders`. */
  encoders: { name: string; media: EncoderMedia; codec: string; description: string }[];
  muxers: { name: string; description: string }[];
  filters: { name: string; io: string; description: string }[];
}

/** A CUDA device as listed by nvenc's `-gpu list` (CUDA order = -hwaccel_device / -gpu numbering). */
export interface GpuInfo {
  index: number;
  name: string;
}

// ---------------------------------------------------------------- diagnostics

export type Severity = "error" | "warning" | "info";

export interface QuickFix {
  label: string;
  nodeId: string;
  /** Shallow patch merged into node.data. */
  patch: Record<string, unknown>;
}

export interface Diagnostic {
  severity: Severity;
  message: string;
  nodeId?: string;
  edgeId?: string;
  fix?: QuickFix;
}

export const MEDIA_LETTER: Record<Media, string> = {
  video: "v",
  audio: "a",
  subtitle: "s",
  data: "d",
  attachment: "t",
};
