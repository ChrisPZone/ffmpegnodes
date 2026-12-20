// Automatic Output file names: folder + prefix + Input name + suffix + extension, from the
// Input behind the Output's first stream. Pure; resolveEncoders writes the result into `path`.
import { findPad, PARAMS_PAD, slotSource } from "../nodes/defs";
import { EXT_FORMAT } from "../validation/compat";
import { throughSelector } from "./selectors";
import { isSequencePattern, splitPath, toFramePattern } from "./sequence";
import type { GEdge, GNode, Graph, InputNodeData, MuxerNodeData } from "./types";

type G = { nodes: GNode[]; edges: GEdge[] };

/** Wires into the Output's connected slots, in slot order. */
function slotEdges(g: G, m: GNode<MuxerNodeData>): GEdge[] {
  return m.data.slots.flatMap((s) => g.edges.filter((e) => e.target === m.id && e.targetHandle === s.id));
}

/** The Input a node's stream comes from, following its first non-parameters wire. */
function inputOf(g: G, node: GNode | undefined, depth = 0): GNode<InputNodeData> | undefined {
  if (!node || depth > 200) return undefined;
  if (node.data.kind === "input") return node as GNode<InputNodeData>;
  const e = g.edges.find((x) => x.target === node.id && x.targetHandle !== PARAMS_PAD);
  if (!e) return undefined;
  const src = throughSelector(g, e.source, e.sourceHandle ?? "");
  return inputOf(g, src?.node, depth + 1);
}

/** The Input behind the Output's first stream (through filters, encoders, HDR10+ and selectors). */
export function outputSourceInput(g: G, m: GNode<MuxerNodeData>): GNode<InputNodeData> | undefined {
  const e = slotEdges(g, m)[0];
  return e && inputOf(g, slotSource(g, e).node);
}

/**
 * The file an Output takes its dates from (`keepDates`): the Input behind slot #0, or, when that
 * stream comes from a generator, the first slot that leads to an Input file. Undefined: none.
 * Image sequence patterns don't count.
 */
export function dateSourcePath(g: G, m: GNode<MuxerNodeData>): string | undefined {
  for (const e of slotEdges(g, m)) {
    const p = inputOf(g, slotSource(g, e).node)?.data.path.trim();
    if (p && !isSequencePattern(p)) return p;
  }
  return undefined;
}

/** "shot_%04d.exr" → "shot", "movie.mp4" → "movie". */
function stemOf(name: string): string {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  if (!isSequencePattern(name)) return stem;
  return stem.replace(/%0?\d*d/g, "").replace(/%%/g, "%").replace(/[_. -]+$/, "");
}

function withSeparator(dir: string): string {
  if (!dir || /[\\/]$/.test(dir)) return dir;
  return dir + (dir.includes("\\") ? "\\" : "/");
}

/** The automatic path of an Output; "" when no Input with a path feeds its first stream. */
export function autoOutputPath(g: G, m: GNode<MuxerNodeData>): string {
  const a = m.data.autoName;
  const input = outputSourceInput(g, m);
  const inPath = input?.data.path.trim();
  if (!a || !input || !inPath) return "";
  const { dir, name } = splitPath(inPath);
  const inExt = /\.([A-Za-z0-9]+)$/.exec(name)?.[1].toLowerCase() ?? "";
  const video = slotEdges(g, m).some((e) => {
    const s = slotSource(g, e);
    return findPad(s.node, s.edge.sourceHandle, "source")?.type.media === "video";
  });
  const ext = a.ext.trim().replace(/^\./, "") || (video || isSequencePattern(name) ? "mkv" : inExt || "mkv");
  const path = `${withSeparator(a.dir.trim()) || dir}${a.prefix}${stemOf(name) || "output"}${a.suffix}.${ext}`;
  return EXT_FORMAT[ext.toLowerCase()] === "image2" && !m.data.singleImage ? toFramePattern(path) : path;
}

/** The path an Output writes to: automatic or the manual one. */
export function outputPath(g: G, m: GNode<MuxerNodeData>): string {
  return m.data.autoName ? autoOutputPath(g, m) : m.data.path;
}

/** The graph with every automatic Output's `path` filled in (idempotent). */
export function resolveOutputPaths<T extends Graph>(g: T): T {
  let changed = false;
  const nodes = g.nodes.map((n) => {
    if (n.data.kind !== "muxer" || !n.data.autoName) return n;
    const path = autoOutputPath(g, n as GNode<MuxerNodeData>);
    if (path === n.data.path) return n;
    changed = true;
    return { ...n, data: { ...n.data, path } };
  });
  return changed ? { ...g, nodes } : g;
}

/** Paths of the Outputs that must not replace an existing file (`overwrite: false`), from a serialized graph. */
export function keepExistingPaths(g: G, outputs: readonly { nodeId: string; path: string }[]): string[] {
  return outputs.filter((o) => g.nodes.find((n) => n.id === o.nodeId && n.data.kind === "muxer" && n.data.overwrite === false)).map((o) => o.path);
}
