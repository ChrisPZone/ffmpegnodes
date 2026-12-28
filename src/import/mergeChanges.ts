// What a merge does to the graph, for the review list: a plain comparison of the two graphs.
import type { EncoderParamsNodeData, FilterNodeData, GEdge, GNode, Graph, InputNodeData, KeyValue, MuxerNodeData } from "../model/types";
import { splitPath } from "../model/sequence";
import { getPads, nodeTitle, PARAMS_PAD } from "../nodes/defs";
import { getEncoderSchema, withDefaults } from "../nodes/defs/encoders";
import { filterDefOf } from "../nodes/defs/generic";

export interface MergeChange {
  nodeId: string;
  kind: "changed" | "added" | "removed";
  title: string;
  /** What tells it apart from others of its kind. */
  detail: string;
  lines: string[];
  /** Worth a second look: it decides which file is read or written. */
  warning?: string;
}

const show = (v: unknown) => (v === "" || v === undefined ? "not set" : v === true ? "on" : v === false ? "off" : String(v));
const arrow = (name: string, was: unknown, now: unknown) => `${name}: ${show(was)} → ${show(now)}`;
const differs = (a: unknown, b: unknown) => JSON.stringify(a) !== JSON.stringify(b);

function detailOf(n: GNode): string {
  const d = n.data;
  if (d.kind === "input") return splitPath(d.path).name;
  if (d.kind === "muxer") return d.autoName ? "automatic name" : splitPath(d.path).name;
  if (d.kind === "encparams") return d.codec;
  return "";
}

/** Names from the definitions, for params of filters and encoders. */
function paramLines(defs: { name: string; label?: string; default: unknown }[], was: Record<string, unknown>, now: Record<string, unknown>): string[] {
  const names = [...new Set([...Object.keys(was), ...Object.keys(now)])];
  return names.flatMap((k) => {
    const def = defs.find((p) => p.name === k);
    const [a, b] = [was[k] ?? def?.default, now[k] ?? def?.default];
    return differs(a, b) ? [arrow(def?.label ?? (k.replace(/^_raw$/, "options")), a, b)] : [];
  });
}

const pairs = (list: KeyValue[]) => Object.fromEntries(list.map((x) => [x.key, x.value]));

const FILE_LABELS: Record<string, string> = {
  format: "Format",
  faststart: "Fast start",
  shortest: "Stop with the shortest stream",
  overwrite: "Overwrite",
  startNumber: "First number",
  singleImage: "Single image",
};
const INPUT_LABELS: Record<string, string> = { ss: "Start", t: "Duration", hwaccel: "Hardware decoding", hwaccel_device: "Decoding device", threads: "Threads", r: "Frame rate", framerate: "Frame rate" };

function dataLines(was: GNode, now: GNode): { lines: string[]; warning?: string } {
  const [a, b] = [was.data, now.data];
  if (a === b) return { lines: [] };
  if (a.kind === "filter" && b.kind === "filter") {
    const [x, y] = [a as FilterNodeData, b as FilterNodeData];
    if (x.defId !== y.defId || x.generic?.name !== y.generic?.name) {
      const text = Object.entries(y.params).filter(([k, v]) => v !== "" && differs(v, filterDefOf(y)?.params.find((p) => p.name === k)?.default));
      return { lines: [`${nodeTitle(x)} → ${nodeTitle(y)}${text.length ? ` (${text.map(([k, v]) => `${k} ${show(v)}`).join(", ")})` : ""}`] };
    }
    return { lines: paramLines(filterDefOf(y)?.params ?? [], x.params, y.params) };
  }
  if (a.kind === "encparams" && b.kind === "encparams") {
    const [x, y] = [a as EncoderParamsNodeData, b as EncoderParamsNodeData];
    const extra = paramLines([], pairs(x.extra), pairs(y.extra));
    const schema = getEncoderSchema(y.codec, y.media);
    if (x.codec !== y.codec) return { lines: [arrow("Codec", x.codec, y.codec), ...paramLines(schema.params, {}, y.params), ...extra] };
    return { lines: [...paramLines(schema.params, withDefaults(schema, x.params), withDefaults(schema, y.params)), ...extra] };
  }
  if (a.kind === "input" && b.kind === "input") {
    const [x, y] = [a as InputNodeData, b as InputNodeData];
    const lines = Object.keys(y.options).flatMap((k) => {
      const [o, n] = [x.options[k as "ss"], y.options[k as "ss"]];
      return differs(o, n) ? [arrow(INPUT_LABELS[k] ?? k, o, n)] : [];
    });
    if (x.path === y.path) return { lines };
    return { lines: [arrow("File", x.path, y.path), ...lines], warning: `Reads another file: ${y.path}` };
  }
  if (a.kind === "muxer" && b.kind === "muxer") {
    const [x, y] = [a as MuxerNodeData, b as MuxerNodeData];
    const lines: string[] = [];
    let warning: string | undefined;
    if (x.path !== y.path || !x.autoName !== !y.autoName) {
      lines.push(arrow("File", x.autoName ? "automatic name" : x.path, y.path));
      warning = `Writes to another file: ${y.path}`;
    }
    for (const [k, label] of Object.entries(FILE_LABELS)) if (differs(x[k], y[k])) lines.push(arrow(label, k === "overwrite" ? x[k] !== false : x[k], k === "overwrite" ? y[k] !== false : y[k]));
    lines.push(...paramLines([], pairs(x.metadata), pairs(y.metadata)));
    y.slots.forEach((s, i) => {
      const old = x.slots.find((o) => o.id === s.id);
      if (!old) return;
      for (const k of ["language", "title", "disposition", "tag"] as const) if (old[k] !== s[k]) lines.push(arrow(`Stream ${i} ${k}`, old[k], s[k]));
    });
    const [before, after] = [x.slots.map((s) => s.id), y.slots.map((s) => s.id)];
    const common = (list: string[], other: string[]) => list.filter((id) => other.includes(id));
    if (differs(common(before, after), common(after, before))) lines.push("The streams are in another order");
    return { lines, warning };
  }
  return { lines: [] };
}

/** Which output a wire leaves from; the name alone changes when a filter becomes another node type. */
function outputIndex(g: Graph, e: GEdge | undefined): number {
  const n = e && g.nodes.find((x) => x.id === e.source);
  return n ? getPads(n).outputs.findIndex((p) => p.id === e.sourceHandle) : -1;
}

/** Wires of nodes that stay: where each input comes from now. */
function wireLines(before: Graph, after: Graph, id: string): string[] {
  const name = (g: Graph, node: string, pad: string | null | undefined) => {
    const n = g.nodes.find((x) => x.id === node)!;
    const p = getPads(n).outputs.find((x) => x.id === pad);
    const several = n.data.kind === "input";
    return `${nodeTitle(n.data)}${several && p ? ` ${p.label}${p.icon ? ", copied" : ""}` : ""}`;
  };
  const node = after.nodes.find((n) => n.id === id)!;
  const pads = getPads(node).inputs;
  const lines: string[] = [];
  const oldPads = getPads(before.nodes.find((n) => n.id === id)!).inputs;
  pads.forEach((p, i) => {
    if (p.id === PARAMS_PAD) return;
    // a filter that became another node type keeps its inputs by position
    const oldId = node.data.kind === "filter" ? oldPads[i]?.id : p.id;
    const was = before.edges.find((e) => e.target === id && e.targetHandle === oldId);
    const now = after.edges.find((e) => e.target === id && e.targetHandle === p.id);
    if (was?.source === now?.source && outputIndex(before, was) === outputIndex(after, now)) return;
    const what = node.data.kind === "muxer" ? `Stream ${i}` : pads.filter((x) => x.id !== PARAMS_PAD).length > 1 ? `Input "${p.label}"` : "Input";
    if (!now) lines.push(`${what}: not connected any more`);
    else if (!was) lines.push(`New ${what.toLowerCase()} from ${name(after, now.source, now.sourceHandle)}`);
    else lines.push(`${what} now from ${name(after, now.source, now.sourceHandle)} (was ${name(before, was.source, was.sourceHandle)})`);
  });
  if (node.data.kind === "muxer") {
    const gone = before.edges.filter((e) => e.target === id && !after.edges.some((x) => x.target === id && x.targetHandle === e.targetHandle));
    for (const e of gone) lines.push(`Stream removed: ${name(before, e.source, e.sourceHandle)}`);
  }
  return lines;
}

function addedLines(n: GNode): { lines: string[]; warning?: string } {
  const d = n.data;
  if (d.kind === "input") return { lines: [], warning: `Reads a new file: ${d.path}` };
  if (d.kind === "muxer") return { lines: [], warning: `Writes a new file: ${d.path}` };
  if (d.kind === "filter") return { lines: paramLines(filterDefOf(d)?.params ?? [], {}, d.params).map((l) => l.replace(/: .* → /, ": ")) };
  if (d.kind === "encparams") {
    const schema = getEncoderSchema(d.codec, d.media);
    return { lines: [...paramLines(schema.params, {}, d.params), ...paramLines([], {}, pairs(d.extra))].map((l) => l.replace(/: .* → /, ": ")) };
  }
  return { lines: [] };
}

export function describeChanges(before: Graph, after: Graph): MergeChange[] {
  if (before === after) return [];
  const was = new Map(before.nodes.map((n) => [n.id, n]));
  const now = new Set(after.nodes.map((n) => n.id));
  const out: MergeChange[] = [];
  for (const n of after.nodes) {
    const old = was.get(n.id);
    const base = { nodeId: n.id, title: nodeTitle((old ?? n).data), detail: detailOf(old ?? n) };
    if (!old) {
      out.push({ ...base, kind: "added", ...addedLines(n) });
      continue;
    }
    const d = dataLines(old, n);
    const lines = [...d.lines, ...wireLines(before, after, n.id)];
    if (lines.length) out.push({ ...base, kind: "changed", lines, ...(d.warning ? { warning: d.warning } : {}) });
  }
  for (const n of before.nodes) if (!now.has(n.id)) out.push({ nodeId: n.id, kind: "removed", title: nodeTitle(n.data), detail: detailOf(n), lines: [] });
  const rank = { changed: 0, added: 1, removed: 2 };
  return out.sort((a, b) => rank[a.kind] - rank[b.kind]);
}
