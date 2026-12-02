// "Use selectors" on an Input: every stream wired from it goes through a Stream Selector whose
// rules pick that same stream today, so the graph keeps working with another file.
import type { EncoderMedia, GEdge, GNode, InputNodeData, SelectorNodeData, StreamInfo } from "../model/types";
import { rankStreams, SELECTOR_FRAMES, SELECTOR_IN, SELECTOR_PACKETS, selectorFor, STREAMS_PAD } from "../model/selectors";
import { newSelectorData, parseInputPad } from "../nodes/defs";

const edgeId = (s: string, sh: string, t: string, th: string) => `e-${s}.${sh}-${t}.${th}`;
const SELECTABLE: string[] = ["video", "audio", "subtitle"];

/** Video, audio and subtitle streams of this Input that are wired straight to something. */
function wiredStreams(nodes: GNode[], edges: GEdge[], inputId: string) {
  const n = nodes.find((x) => x.id === inputId);
  if (n?.data.kind !== "input" || !n.data.probe) return [];
  const used = new Set(edges.filter((e) => e.source === inputId).map((e) => parseInputPad(e.sourceHandle ?? "")?.streamIndex));
  return n.data.probe.streams.filter((s) => used.has(s.index) && SELECTABLE.includes(s.codec_type));
}

export function canAddSelectors(nodes: GNode[], edges: GEdge[], id: string): boolean {
  return wiredStreams(nodes, edges, id).length > 0;
}

/**
 * One selector per wired stream, in a column where the Input was (the Input moves left).
 * Each selector's rules come from its stream (language, 5.1+); "Pick" is set so that it picks
 * exactly that stream in the current file.
 */
export interface InsertSelectorsOptions {
  /** Which wired streams get a selector (default: all). */
  only?: (s: StreamInfo) => boolean;
  /** Where the selector for a stream goes (default: a column where the Input was, 170 px apart). */
  place?: (s: StreamInfo, i: number) => { x: number; y: number };
  /** Move the Input 300 px left to make room (default true). */
  moveInput?: boolean;
}

export function insertSelectors(
  nodes: GNode[],
  edges: GEdge[],
  inputId: string,
  newId: (kind: string) => string,
  opts: InsertSelectorsOptions = {},
): { nodes: GNode[]; edges: GEdge[]; ids: string[] } {
  const input = nodes.find((x) => x.id === inputId) as GNode<InputNodeData> | undefined;
  const streams = wiredStreams(nodes, edges, inputId).filter(opts.only ?? (() => true));
  if (!input || !streams.length) return { nodes, edges, ids: [] };
  const place = opts.place ?? ((_s: StreamInfo, i: number) => ({ x: input.position.x, y: input.position.y + i * 170 }));
  const all = input.data.probe!.streams;
  const added: GNode[] = [];
  const bySelector = new Map<number, string>();
  const rulesOf = (d: SelectorNodeData) => JSON.stringify({ ...d, nth: 0 });
  const wired = new Set(streams.map((s) => s.index));
  streams.forEach((s, i) => {
    const data = selectorFor(s, newSelectorData(s.codec_type as EncoderMedia));
    const ranked = rankStreams(data, all);
    const at = Math.max(0, ranked.indexOf(s));
    // Audio picks the best match of its rules (an existing 5.1 beats a wired 7.1.4); only streams wired
    // next to it with the same rules push it to 2nd best. Video and subtitles pick exactly the wired stream.
    data.nth =
      s.codec_type === "audio"
        ? ranked.slice(0, at).filter((o) => wired.has(o.index) && rulesOf(selectorFor(o, newSelectorData("audio"))) === rulesOf(data)).length
        : at;
    const id = newId("selector");
    bySelector.set(s.index, id);
    added.push({ id, position: place(s, i), data });
  });
  const out: GEdge[] = [];
  for (const e of edges) {
    const p = e.source === inputId ? parseInputPad(e.sourceHandle ?? "") : undefined;
    const sel = p && bySelector.get(p.streamIndex);
    if (!p || !sel) {
      out.push(e);
      continue;
    }
    const handle = p.domain === "frames" ? SELECTOR_FRAMES : SELECTOR_PACKETS;
    out.push({ ...e, id: edgeId(sel, handle, e.target, e.targetHandle ?? ""), source: sel, sourceHandle: handle });
  }
  for (const sel of bySelector.values()) {
    out.push({ id: edgeId(inputId, STREAMS_PAD, sel, SELECTOR_IN), source: inputId, sourceHandle: STREAMS_PAD, target: sel, targetHandle: SELECTOR_IN });
  }
  const moved = opts.moveInput === false ? nodes : nodes.map((n) => (n.id === inputId ? { ...n, position: { x: n.position.x - 300, y: n.position.y } } : n));
  return { nodes: [...moved, ...added], edges: out, ids: added.map((n) => n.id) };
}
