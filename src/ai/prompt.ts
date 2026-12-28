// The text an AI needs to change the graph's command, for "Copy for AI" and "Ask AI…". Pure, so it
// can be tested. The command comes from serialize(graph, { instanceIds: true }): every filter is
// named after its node, and the answer is merged back into the graph.
import type { Capabilities, GNode, GpuInfo, Graph, InputNodeData, MuxerNodeData, StreamInfo } from "../model/types";
import { formatCommand, type ShellFlavor } from "../serializer/shellQuote";

export interface AiPromptInput {
  /** The command's arguments, from serialize with `instanceIds`. */
  args: string[];
  /** The Input nodes in -i order (the serializer's `inputOrder`). */
  inputOrder: string[];
  /** The editor graph, for the parts the command doesn't show. */
  graph: Graph;
  flavor: ShellFlavor;
  caps?: Capabilities;
  gpus?: GpuInfo[];
  /** Ask AI: what the user wants. Without it the text ends where they write it. */
  request?: string;
  /** Errors the graph has now. */
  problems?: string[];
  /** Last lines of a failed job. */
  log?: string[];
}

const ONE_COMMAND = "- One command only: no pipes, no shell scripts, no -filter_complex_script.";
const INSTRUCTIONS = [
  "I build ffmpeg commands in ffmpegnodes, a node editor. This is my current command, the streams of its input files and my setup.",
  "Please answer with one complete ffmpeg command in a code block, then explain your changes in a few lines.",
  "- Keep the input and output file paths.",
  "- Filters are named after their node, like scale@filter-1a. Keep the @ names on filters you keep or change; new filters get none.",
  ONE_COMMAND,
];
/** The graph has no command yet. */
const NEW_INSTRUCTIONS = [
  "I build ffmpeg commands in ffmpegnodes, a node editor. My graph has no command yet.",
  "Please answer with one complete ffmpeg command in a code block, then explain it in a few lines.",
  ONE_COMMAND,
];
/** Ask AI: the answer is read by the app, and the user can answer back. */
const MAY_ASK = "- If you need to know something first, or no command is needed, answer without a command.";

const HW_ENCODER = /_(nvenc|qsv|amf|videotoolbox|vaapi)$/;

/** "24000/1001" → "23.976". */
function rate(r: string | undefined): string | undefined {
  const m = /^(\d+)\/(\d+)$/.exec(r ?? "");
  if (!m || m[2] === "0" || m[1] === "0") return undefined;
  return String(Math.round((Number(m[1]) / Number(m[2])) * 1000) / 1000);
}

/** 5025.3 → "1:23:45". */
function clock(sec: number): string {
  const s = Math.round(sec);
  const hms = [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60];
  return hms[0] ? `${hms[0]}:${String(hms[1]).padStart(2, "0")}:${String(hms[2]).padStart(2, "0")}` : `${hms[1]}:${String(hms[2]).padStart(2, "0")}`;
}

const TRANSFER: Record<string, string> = { smpte2084: "HDR PQ", "arib-std-b67": "HDR HLG" };

export function streamLine(s: StreamInfo): string {
  const parts = [`#${s.index} ${s.codec_type}`, s.codec_name ?? "unknown codec"];
  if (s.codec_type === "video") {
    if (s.width && s.height) parts.push(`${s.width}x${s.height}`);
    const fps = rate(s.avg_frame_rate) ?? rate(s.r_frame_rate);
    if (fps) parts.push(`${fps} fps`);
    if (s.pix_fmt) parts.push(s.pix_fmt);
    if (s.color_transfer && TRANSFER[s.color_transfer]) parts.push(TRANSFER[s.color_transfer]);
    if (s.field_order && !["progressive", "unknown"].includes(s.field_order)) parts.push("interlaced");
  }
  if (s.codec_type === "audio") {
    if (s.channels) parts.push(s.channel_layout ? `${s.channel_layout} (${s.channels} ch)` : `${s.channels} ch`);
    if (s.sample_rate) parts.push(`${s.sample_rate} Hz`);
  }
  const lang = s.tags?.language ?? s.tags?.LANGUAGE;
  if (lang && lang !== "und") parts.push(`language ${lang}`);
  const title = s.tags?.title ?? s.tags?.TITLE;
  if (title) parts.push(`title "${title}"`);
  const flags = ["default", "forced", "hearing_impaired", "comment"].filter((k) => s.disposition?.[k]);
  if (flags.length) parts.push(flags.join(", "));
  return parts.join(", ");
}

function inputLines(n: GNode<InputNodeData>, k: number): string[] {
  const head = `Input ${k}: ${n.data.path}`;
  const p = n.data.probe;
  if (!p) return [`${head} (not read)`];
  const dur = Number(p.format.duration);
  return [
    `${head}${p.format.format_name ? `, ${p.format.format_name}` : ""}${Number.isFinite(dur) && dur > 0 ? `, ${clock(dur)}` : ""}`,
    ...p.streams.map((s) => `  ${streamLine(s)}`),
  ];
}

/** Graph parts the command doesn't show, so the AI doesn't try to add or fix them. */
export function hiddenParts(g: Graph): string[] {
  const of = <K extends string>(kind: K) => g.nodes.filter((n) => n.data.kind === kind);
  const out: string[] = [];
  if (of("selector").length) out.push("Stream Selectors pick the input streams by rule (language, channels …), so another file may use other stream numbers.");
  for (const n of of("input") as GNode<InputNodeData>[]) {
    if (n.data.batch?.items.length) out.push(`${n.data.path} is one file of a batch: the same graph runs for every file of a list.`);
  }
  const outputs = of("muxer") as GNode<MuxerNodeData>[];
  if (outputs.some((n) => n.data.autoName && !n.data.disabled)) out.push("Output file names are made from the input file name.");
  const off = outputs.filter((n) => n.data.disabled).length;
  if (off) out.push(`${off} more Output${off === 1 ? " is" : "s are"} switched off and not in the command.`);
  if (of("hdr10plus").length) out.push("HDR10+ metadata is measured and added to the video after the encode, in separate steps.");
  return out;
}

export function aiPrompt(p: AiPromptInput): string {
  const inputs = p.inputOrder.flatMap((id) => {
    const n = p.graph.nodes.find((x) => x.id === id);
    return n?.data.kind === "input" ? [n as GNode<InputNodeData>] : [];
  });
  if (!p.args.length) inputs.push(...p.graph.nodes.filter((n): n is GNode<InputNodeData> => n.data.kind === "input" && !!n.data.path.trim()));
  const hw = [...new Set((p.caps?.encoders ?? []).map((e) => e.name).filter((n) => HW_ENCODER.test(n)))];
  const version = p.caps?.version.replace(/\s+Copyright.*$/is, "").trim();
  const setup = [
    ...(version ? [`${version}.`] : []),
    hw.length ? `Hardware encoders in my ffmpeg: ${hw.join(", ")}.` : "My ffmpeg has no hardware encoders.",
    ...(p.gpus?.length ? [`NVIDIA GPUs: ${p.gpus.map((g) => `${g.index}: ${g.name}`).join(", ")}.`] : []),
    `ffmpegnodes runs the command as an argument list, not through a shell; it is shown here quoted for ${p.flavor === "powershell" ? "PowerShell" : "bash"}.`,
  ];
  const hidden = hiddenParts(p.graph);
  return [
    ...(p.args.length ? INSTRUCTIONS : NEW_INSTRUCTIONS),
    ...(p.request === undefined ? [] : [MAY_ASK]),
    ...(p.args.length ? ["", "Command:", "```", formatCommand("ffmpeg", p.args, p.flavor), "```"] : []),
    ...(inputs.length ? ["", "Input files:", ...inputs.flatMap((n, k) => inputLines(n, k))] : []),
    "",
    "Setup:",
    ...setup.map((s) => `- ${s}`),
    ...(hidden.length ? ["", "Also in my graph, not visible in the command:", ...hidden.map((s) => `- ${s}`)] : []),
    ...(p.problems?.length ? ["", "Problems ffmpegnodes reports now:", ...p.problems.map((s) => `- ${s}`)] : []),
    ...(p.log?.length ? ["", "My last run failed. The end of its log:", "```", ...p.log, "```"] : []),
    "",
    `What I want: ${p.request?.trim() ?? ""}`,
  ].join("\n");
}
