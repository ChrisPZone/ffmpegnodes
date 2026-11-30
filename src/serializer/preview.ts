// Preview node → an ffmpeg command that writes one PNG frame of the graph at that pad to stdout.
// Pure: builds a throw-away graph (the preview's upstream branch + a PNG encoder and a pipe
// Output) and runs the normal serializer on it, so GPU transfers, filter chains and input
// options come out exactly like in the real command.
import type { GEdge, GNode, Graph, InputNodeData, MuxerNodeData, PreviewNodeData } from "../model/types";
import { newEncoderData, newEncoderParamsData, newMuxerData, PARAMS_PAD, PREVIEW_PAD } from "../nodes/defs";
import { isImageFile, isSequencePattern } from "../model/sequence";
import { negotiate } from "../validation/negotiate";
import { parseTime, serialize } from "./index";

export interface PreviewCommand {
  /** ffmpeg arguments (without the program); empty when `error` is set. */
  args: string[];
  error?: string;
}

const ENC = "__preview.enc";
const PARAMS = "__preview.params";
const MUX = "__preview.mux";

/** True for pix_fmts with an alpha channel (yuva420p, rgba, gbrap, ya8 …). */
export const hasAlpha = (pix?: string) => !!pix && /^(yuva|gbrap|rgba|bgra|argb|abgr|ya\d|rgba64|bgra64)/.test(pix);

/** Seconds → a short -ss value ("55", "225.5"). */
const secs = (n: number) => String(Math.round(n * 1000) / 1000);

/** A single still image: seeking into it would give no frame. */
function isStill(d: InputNodeData): boolean {
  const p = d.path.trim();
  return isImageFile(p) && !isSequencePattern(p) && d.options.loop.trim() !== "1";
}

/**
 * The graph without its sinks (Outputs, Previews and HDR10+ nodes), for throw-away commands
 * that wire their own pipe Output to some pad. Inputs seek `offset` seconds further (added to
 * their own -ss, taken off their -t); single still images are not seeked.
 */
export function sinklessGraph(g: Graph, offset = 0): Graph | { error: string } {
  const sinks = new Set(g.nodes.filter((n) => n.data.kind === "muxer" || n.data.kind === "preview" || n.data.kind === "hdr10plus").map((n) => n.id));
  const nodes: GNode[] = [];
  for (const n of g.nodes) {
    if (sinks.has(n.id)) continue;
    if (n.data.kind === "input" && offset > 0 && !isStill(n.data)) {
      const o = n.data.options;
      const t = o.t.trim() ? parseTime(o.t) : undefined;
      if (t !== undefined && t - offset <= 0) {
        return { error: `The time is past the end of the trimmed Input (-t ${o.t.trim()}).` };
      }
      const options = { ...o, ss: secs((parseTime(o.ss) ?? 0) + offset), t: t !== undefined ? secs(t - offset) : o.t };
      nodes.push({ ...n, data: { ...n.data, options } });
    } else nodes.push(n);
  }
  const edges: GEdge[] = g.edges.filter((e) => !sinks.has(e.source) && !sinks.has(e.target));
  return { nodes, edges };
}

/**
 * The ffmpeg arguments that render the Preview node `previewId` as one PNG on stdout.
 * The preview time is added to every Input's own -ss (and taken off its -t), so the
 * seek stays a fast input seek. Filters that shift timestamps are not accounted for.
 */
export function previewCommand(g: Graph, previewId: string): PreviewCommand {
  const preview = g.nodes.find((n) => n.id === previewId);
  if (!preview || preview.data.kind !== "preview") return { args: [], error: "Not a Preview node." };
  const feed = g.edges.find((e) => e.target === previewId && e.targetHandle === PREVIEW_PAD);
  if (!feed) return { args: [], error: "Connect a video frames pad." };

  const time = (preview.data as PreviewNodeData).time.trim();
  const offset = time ? parseTime(time) : 0;
  if (offset === undefined || offset < 0) return { args: [], error: `"${time}" is not a time. Use 00:03:45 or 55.` };

  const branch = sinklessGraph(g, offset);
  if ("error" in branch) return { args: [], error: branch.error };
  const { nodes, edges } = branch;

  // PNG encoder + pipe Output on the preview's source pad
  const src = negotiate({ nodes, edges }).padFormat(feed.source, feed.sourceHandle ?? "");
  const params = newEncoderParamsData("video", "png");
  params.params = { ...params.params, pix_fmt: hasAlpha(src?.media === "video" ? src.pix_fmt : undefined) ? "rgba" : "rgb24", compression_level: 1 };
  const mux: MuxerNodeData = { ...newMuxerData("pipe:1"), format: "image2pipe", faststart: false };
  const at = { x: 0, y: 0 };
  nodes.push(
    { id: PARAMS, position: at, data: params },
    { id: ENC, position: at, data: newEncoderData("video") },
    { id: MUX, position: at, data: mux },
  );
  edges.push(
    { id: `${PARAMS}>`, source: PARAMS, sourceHandle: PARAMS_PAD, target: ENC, targetHandle: PARAMS_PAD },
    { id: `${ENC}<`, source: feed.source, sourceHandle: feed.sourceHandle, target: ENC, targetHandle: "in" },
    { id: `${ENC}>`, source: ENC, sourceHandle: "out", target: MUX, targetHandle: mux.slots[0].id },
  );

  const ser = serialize({ nodes, edges });
  const err = ser.diagnostics.find((d) => d.severity === "error");
  if (err) return { args: [], error: err.message };
  const args = [...ser.args];
  if (args[args.length - 1] !== "pipe:1") return { args: [], error: "Could not build the preview command." };
  args.splice(args.length - 1, 0, "-frames:v", "1");
  return { args: ["-v", "error", "-nostdin", "-hide_banner", ...args] };
}
