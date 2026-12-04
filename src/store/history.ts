import type { Edge, Node } from "@xyflow/react";
import type { NodeData } from "../model/types";

/** Undo steps kept per window. */
export const HISTORY_LIMIT = 100;

/** The graph as it was before one edit. Selection is not part of it. */
export interface Snapshot {
  nodes: Node<NodeData>[];
  edges: Edge[];
  /** Which opened document the graph belongs to (bumped by New / Open / Wizard). */
  doc: number;
}

/** `past` ends with the newest step; `future` ends with the next one to redo. */
export interface History {
  past: Snapshot[];
  future: Snapshot[];
  /** Project path of each document left by New / Open or by undo / redo. */
  paths: Record<number, string | undefined>;
}

export const emptyHistory = (): History => ({ past: [], future: [], paths: {} });

/** Records `s` as the newest undo step; a new edit drops what could be redone. */
export function pushStep(h: History, s: Snapshot, limit = HISTORY_LIMIT): History {
  return { ...h, past: [...h.past, s].slice(-limit), future: [] };
}

/** Undo: the snapshot to go back to, with `current` moved to the redo list. */
export function stepBack(h: History, current: Snapshot): { history: History; to: Snapshot } | undefined {
  const to = h.past.at(-1);
  if (!to) return undefined;
  return { history: { ...h, past: h.past.slice(0, -1), future: [...h.future, current] }, to };
}

/** Redo: the snapshot to go forward to, with `current` moved to the undo list. */
export function stepForward(h: History, current: Snapshot): { history: History; to: Snapshot } | undefined {
  const to = h.future.at(-1);
  if (!to) return undefined;
  return { history: { ...h, past: [...h.past, current], future: h.future.slice(0, -1) }, to };
}

/**
 * The nodes of a snapshot as they go back on the canvas: the current selection stays, and
 * flags of work that was running when the snapshot was taken are cleared (a probe or a black
 * bar detection that has finished since would otherwise show as running for good).
 */
export function restoreNodes(nodes: Node<NodeData>[], selected: ReadonlySet<string>): Node<NodeData>[] {
  return nodes.map((n) => {
    let data = n.data;
    if (data.kind === "input" && data.probing) data = { ...data, probing: false };
    if (data.kind === "filter" && data.letterbox?.running) data = { ...data, letterbox: { ...data.letterbox, running: false } };
    const sel = selected.has(n.id);
    if (data === n.data && !!n.selected === sel && !n.dragging) return n;
    return { ...n, data, selected: sel, dragging: false };
  });
}

/** The wires of a snapshot with the current selection. */
export function restoreEdges(edges: Edge[], selected: ReadonlySet<string>): Edge[] {
  return edges.map((e) => (!!e.selected === selected.has(e.id) ? e : { ...e, selected: selected.has(e.id) }));
}
