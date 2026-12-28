// "Arrange": new positions for the whole graph, in columns from the Inputs to the Outputs.
//
// A layered layout: every node gets a column, the nodes of a column are ordered so that few wires
// cross, then chains are lined up so their wires run straight. Unconnected parts of the graph are
// laid out on their own and stacked in the order they have now.
import { getPads, HDR10PLUS_IN, PARAMS_PAD } from "../nodes/defs";
import type { GEdge, GNode, Graph } from "./types";

export interface Point {
  x: number;
  y: number;
}

/** What the canvas knows about drawn nodes; estimates are used where it returns undefined. */
export interface Measure {
  size?: (id: string) => { w: number; h: number } | undefined;
  /** Middle of a pad, measured from the top of its node. */
  padY?: (id: string, pad: string, side: "source" | "target") => number | undefined;
}

export const ARRANGE_GAP = {
  column: 90,
  row: 40,
  /** Around a wire that passes a column between two nodes. */
  wire: 20,
  /** Between a Preview and the node it shows, which it sits above. */
  preview: 24,
  /** Between parts of the graph that are not connected. */
  part: 90,
};

/** Ordering sweeps; few-node graphs settle after two or three. */
const SWEEPS = 12;

/** A node in its column, or the place where a long wire passes one (no `node`). */
interface Cell {
  node?: GNode;
  col: number;
  w: number;
  /** Extent above and below `y`, which is the node's top or the wire itself. */
  above: number;
  below: number;
  /** Row this cell is lined up with others in, and its offset there. */
  row: number;
  dy: number;
}

/** A wire, or the part of a long one, between two neighbouring columns. */
interface Link {
  from: Cell;
  to: Cell;
  /** Where it leaves and enters, from each cell's `y`. */
  y0: number;
  y1: number;
  straight: boolean;
}

/** Positions for every node of `g`, by id. The top left corner of the graph stays where it is. */
export function arrange(g: Graph, measure: Measure = {}): Map<string, Point> {
  const out = new Map<string, Point>();
  if (!g.nodes.length) return out;
  const size = (n: GNode) => measure.size?.(n.id) ?? estimateSize(n);
  const padY = (n: GNode, pad: string, side: "source" | "target") => measure.padY?.(n.id, pad, side) ?? estimatePadY(n, pad, side);

  // Previews sit above the node they show and move with it
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  const previews = new Map<string, GNode[]>();
  const attached = new Set<string>();
  for (const n of g.nodes) {
    if (n.data.kind !== "preview") continue;
    const host = byId.get(g.edges.find((e) => e.target === n.id)?.source ?? "");
    if (!host) continue;
    previews.set(host.id, [...(previews.get(host.id) ?? []), n]);
    attached.add(n.id);
  }
  const nodes = g.nodes.filter((n) => !attached.has(n.id));
  const edges = g.edges.filter((e) => e.source !== e.target && byId.has(e.source) && byId.has(e.target) && !attached.has(e.target));

  const cellOf = (node: GNode, col: number): Cell => {
    const own = size(node);
    const over = (previews.get(node.id) ?? []).map(size);
    return {
      node,
      col,
      w: Math.max(own.w, ...over.map((s) => s.w)),
      above: over.reduce((h, s) => h + s.h + ARRANGE_GAP.preview, 0),
      below: own.h,
      row: 0,
      dy: 0,
    };
  };
  const put = (node: GNode, x: number, y: number) => {
    out.set(node.id, { x: Math.round(x), y: Math.round(y) });
    let top = y;
    for (const p of previews.get(node.id) ?? []) {
      top -= size(p).h + ARRANGE_GAP.preview;
      out.set(p.id, { x: Math.round(x), y: Math.round(top) });
    }
  };

  const left = Math.min(...g.nodes.map((n) => n.position.x));
  const top = Math.min(...g.nodes.map((n) => n.position.y));
  let y = top;
  const parts = connectedParts(nodes, edges);
  const topOf = (part: GNode[]) => Math.min(...part.map((n) => n.position.y));
  const wired = parts.filter((p) => p.length > 1).sort((a, b) => topOf(a) - topOf(b));
  for (const part of wired) {
    const ids = new Set(part.map((n) => n.id));
    const cells = placePart(part, edges.filter((e) => ids.has(e.source)), cellOf, padY).filter((c) => c.cell.node);
    const first = Math.min(...cells.map((c) => c.y - c.cell.above));
    for (const c of cells) put(c.cell.node!, left + c.x, y + c.y - first);
    y += Math.max(...cells.map((c) => c.y + c.cell.below)) - first + ARRANGE_GAP.part;
  }
  // nodes without wires: one row at the bottom
  let x = left;
  const loose = parts.filter((p) => p.length === 1).map(([n]) => cellOf(n, 0));
  const above = Math.max(0, ...loose.map((c) => c.above));
  for (const c of loose.sort((a, b) => a.node!.position.x - b.node!.position.x)) {
    put(c.node!, x, y + above);
    x += c.w + ARRANGE_GAP.column;
  }
  return out;
}

function connectedParts(nodes: GNode[], edges: GEdge[]): GNode[][] {
  const near = new Map<string, string[]>(nodes.map((n) => [n.id, []]));
  for (const e of edges) {
    near.get(e.source)?.push(e.target);
    near.get(e.target)?.push(e.source);
  }
  const part = new Map<string, number>();
  const parts: GNode[][] = [];
  for (const n of nodes) {
    if (!part.has(n.id)) {
      const todo = [n.id];
      part.set(n.id, parts.length);
      for (let id = todo.pop(); id !== undefined; id = todo.pop()) {
        for (const m of near.get(id) ?? []) {
          if (part.has(m)) continue;
          part.set(m, parts.length);
          todo.push(m);
        }
      }
      parts.push([]);
    }
    parts[part.get(n.id)!].push(n);
  }
  return parts;
}

/** Wires without those that close a loop (only a broken project file has any). */
function withoutLoops(nodes: GNode[], edges: GEdge[]): GEdge[] {
  const from = new Map<string, GEdge[]>();
  for (const e of edges) from.set(e.source, [...(from.get(e.source) ?? []), e]);
  const state = new Map<string, "open" | "done">();
  const loops = new Set<GEdge>();
  const visit = (id: string) => {
    state.set(id, "open");
    for (const e of from.get(id) ?? []) {
      if (state.get(e.target) === "open") loops.add(e);
      else if (!state.has(e.target)) visit(e.target);
    }
    state.set(id, "done");
  };
  for (const n of nodes) if (!state.has(n.id)) visit(n.id);
  return edges.filter((e) => !loops.has(e));
}

/**
 * Column of every node: Inputs first, selectors next to them, then filters pushed right towards
 * what they feed, a column for parameters, all encoders in one column, and the Outputs last.
 */
function columns(nodes: GNode[], edges: GEdge[]): Map<string, number> {
  const kind = new Map(nodes.map((n) => [n.id, n.data.kind]));
  // an encoder leaves the column before it to parameters nodes
  const step = (e: GEdge) => (kind.get(e.target) === "encoder" && kind.get(e.source) !== "encparams" ? 2 : 1);
  const into = (id: string) => edges.filter((e) => e.target === id);
  const floor = new Map<string, number>();
  const depths = () => {
    const depth = new Map<string, number>();
    const of = (id: string): number => {
      const known = depth.get(id);
      if (known !== undefined) return known;
      const d = Math.max(floor.get(id) ?? 0, ...into(id).map((e) => of(e.source) + step(e)));
      depth.set(id, d);
      return d;
    };
    nodes.forEach((n) => of(n.id));
    return depth;
  };
  /** Gives all nodes of a kind the column of the rightmost one. */
  const alignKind = (k: string) => {
    const d = depths();
    const same = nodes.filter((n) => n.data.kind === k);
    const col = Math.max(0, ...same.map((n) => d.get(n.id)!));
    for (const n of same) floor.set(n.id, col);
  };
  alignKind("encoder");
  alignKind("muxer");
  const depth = depths();

  const col = new Map<string, number>();
  const of = (id: string): number => {
    const known = col.get(id);
    if (known !== undefined) return known;
    const outs = edges.filter((e) => e.source === id);
    const k = kind.get(id);
    const stays = !outs.length || k === "input" || k === "selector" || k === "encoder";
    const c = stays ? depth.get(id)! : Math.min(...outs.map((e) => of(e.target) - step(e)));
    col.set(id, c);
    return c;
  };
  nodes.forEach((n) => of(n.id));
  return col;
}

function placePart(
  nodes: GNode[],
  allEdges: GEdge[],
  cellOf: (n: GNode, col: number) => Cell,
  padY: (n: GNode, pad: string, side: "source" | "target") => number,
): { cell: Cell; x: number; y: number }[] {
  const edges = withoutLoops(nodes, allEdges);
  const col = columns(nodes, edges);
  const first = Math.min(...col.values());
  const cells = new Map(nodes.map((n) => [n.id, cellOf(n, col.get(n.id)! - first)]));
  const all = [...cells.values()];

  // wires, cut at every column they pass
  const links: Link[] = [];
  const mainWires = straightWires(nodes, edges);
  for (const e of edges) {
    const from = cells.get(e.source)!;
    const to = cells.get(e.target)!;
    const y0 = padY(from.node!, e.sourceHandle ?? "", "source");
    const y1 = padY(to.node!, e.targetHandle ?? "", "target");
    let at = from;
    for (let c = from.col + 1; c <= to.col; c++) {
      const next = c === to.col ? to : { col: c, w: 0, above: 0, below: 0, row: 0, dy: 0 };
      if (next !== to) all.push(next);
      links.push({ from: at, to: next, y0: at === from ? y0 : 0, y1: next === to ? y1 : 0, straight: mainWires.has(e) || (at !== from && next !== to) });
      at = next;
    }
  }

  const order = orderCells(all, links);
  const ys = rowPositions(order, links);

  const xs: number[] = [];
  order.forEach((_, i) => xs.push(i ? xs[i - 1] + Math.max(0, ...order[i - 1].map((c) => c.w)) + ARRANGE_GAP.column : 0));
  return all.map((cell) => ({ cell, x: xs[cell.col], y: ys.get(cell)! }));
}

/** Wires that should run straight: the only wire out of a node into the main pad of the next one. */
function straightWires(nodes: GNode[], edges: GEdge[]): Set<GEdge> {
  const found = new Set<GEdge>();
  for (const n of nodes) {
    const ins = edges.filter((e) => e.target === n.id && e.targetHandle !== PARAMS_PAD);
    if (n.data.kind === "muxer" && ins.length > 1) continue;
    const pads = getPads(n).inputs.map((p) => p.id);
    const main = n.data.kind === "hdr10plus" ? ins.find((e) => e.targetHandle === HDR10PLUS_IN) : ins.sort((a, b) => pads.indexOf(a.targetHandle ?? "") - pads.indexOf(b.targetHandle ?? ""))[0];
    if (main && edges.filter((e) => e.source === main.source).length === 1) found.add(main);
  }
  return found;
}

/** The cells of each column from top to bottom, with few crossing wires. */
function orderCells(all: Cell[], links: Link[]): Cell[][] {
  const width = Math.max(...all.map((c) => c.col)) + 1;
  const into = new Map<Cell, Link[]>(all.map((c) => [c, []]));
  const outOf = new Map<Cell, Link[]>(all.map((c) => [c, []]));
  for (const l of links) {
    into.get(l.to)!.push(l);
    outOf.get(l.from)!.push(l);
  }
  // start: walk back from the ends, along each node's pads from top to bottom
  let order: Cell[][] = Array.from({ length: width }, () => []);
  const seen = new Set<Cell>();
  const visit = (c: Cell) => {
    if (seen.has(c)) return;
    seen.add(c);
    order[c.col].push(c);
    for (const l of [...into.get(c)!].sort((a, b) => a.y1 - b.y1)) visit(l.from);
  };
  const ends = all.filter((c) => !outOf.get(c)!.length);
  // not by current position: arranging twice must give the same result
  for (const c of [...ends].sort((a, b) => b.col - a.col)) visit(c);

  let best = order;
  let bestCrossings = crossings(order, links);
  for (let i = 0; i < SWEEPS && bestCrossings > 0; i++) {
    const back = i % 2 === 0; // towards the Inputs
    order = order.map((c) => [...c]);
    for (let k = 1; k < width; k++) {
      const c = back ? width - 1 - k : k;
      const at = new Map(order[back ? c + 1 : c - 1].map((x, j) => [x, j]));
      // pads count as steps within their node
      const value = (cell: Cell, j: number) => {
        const ls = (back ? outOf : into).get(cell)!;
        if (!ls.length) return j;
        return ls.reduce((s, l) => s + (back ? at.get(l.to)! + l.y1 / (l.to.below + 1) : at.get(l.from)! + l.y0 / (l.from.below + 1)), 0) / ls.length;
      };
      order[c] = order[c].map((cell, j) => ({ cell, v: value(cell, j) })).sort((a, b) => a.v - b.v).map((x) => x.cell);
    }
    const n = crossings(order, links);
    if (n < bestCrossings) [best, bestCrossings] = [order, n];
  }
  return best;
}

/** Whether two wires between the same two columns cross. */
function cross(a: Link, b: Link, at: Map<Cell, number>): boolean {
  const start = at.get(a.from)! - at.get(b.from)! || a.y0 - b.y0;
  const end = at.get(a.to)! - at.get(b.to)! || a.y1 - b.y1;
  return start * end < 0;
}

function crossings(order: Cell[][], links: Link[]): number {
  const at = new Map(order.flatMap((c) => c.map((cell, i) => [cell, i] as const)));
  let n = 0;
  for (const group of byColumn(links)) for (let i = 0; i < group.length; i++) for (let j = 0; j < i; j++) if (cross(group[i], group[j], at)) n++;
  return n;
}

function byColumn(links: Link[]): Link[][] {
  const groups: Link[][] = [];
  for (const l of links) (groups[l.from.col] ??= []).push(l);
  return groups.filter(Boolean);
}

/**
 * The y of every cell. Cells joined by straight wires form a row that moves as one. Rows are packed
 * from the top, then each moves towards the middle of what it is wired to, as far as there is room.
 */
function rowPositions(order: Cell[][], links: Link[]): Map<Cell, number> {
  const at = new Map(order.flatMap((c) => c.map((cell, i) => [cell, i] as const)));
  const next = new Map<Cell, Link>();
  const hasPrev = new Set<Cell>();
  for (const group of byColumn(links)) {
    const taken: Link[] = [];
    // long wires first: they are the ones that look worst with a bend
    const passing = (l: Link) => Number(!l.from.node) + Number(!l.to.node);
    for (const l of group.filter((x) => x.straight).sort((a, b) => passing(b) - passing(a))) {
      if (next.has(l.from) || hasPrev.has(l.to) || taken.some((t) => cross(t, l, at))) continue;
      taken.push(l);
      next.set(l.from, l);
      hasPrev.add(l.to);
    }
  }
  const rows: Cell[][] = [];
  for (const start of order.flat()) {
    if (hasPrev.has(start)) continue;
    const row: Cell[] = [];
    let dy = 0;
    for (let c: Cell | undefined = start; c; ) {
      c.row = rows.length;
      c.dy = dy;
      row.push(c);
      const l: Link | undefined = next.get(c);
      if (l) dy += l.y0 - l.y1;
      c = l?.to;
    }
    rows.push(row);
  }

  // least distance between rows, from neighbours in a column
  const limits: { up: number; down: number; d: number }[] = [];
  for (const cs of order) {
    for (let i = 1; i < cs.length; i++) {
      const [a, b] = [cs[i - 1], cs[i]];
      const gap = a.node && b.node ? ARRANGE_GAP.row : ARRANGE_GAP.wire;
      limits.push({ up: a.row, down: b.row, d: a.dy + a.below + gap + b.above - b.dy });
    }
  }
  const pos = rows.map((r) => Math.max(...r.map((c) => c.above - c.dy)));
  for (let i = 0, moved = true; moved && i <= rows.length; i++) {
    moved = false;
    for (const l of limits) {
      if (pos[l.down] >= pos[l.up] + l.d) continue;
      pos[l.down] = pos[l.up] + l.d;
      moved = true;
    }
  }
  const settle = (r: number) => {
    const wants = links.flatMap((l) => {
      if (l.from.row === l.to.row) return [];
      if (l.from.row === r) return [pos[l.to.row] + l.to.dy + l.y1 - l.from.dy - l.y0];
      if (l.to.row === r) return [pos[l.from.row] + l.from.dy + l.y0 - l.to.dy - l.y1];
      return [];
    });
    if (!wants.length) return;
    const lo = Math.max(-Infinity, ...limits.filter((l) => l.down === r).map((l) => pos[l.up] + l.d));
    const hi = Math.min(Infinity, ...limits.filter((l) => l.up === r).map((l) => pos[l.down] - l.d));
    const want = wants.reduce((a, b) => a + b, 0) / wants.length;
    pos[r] = Math.max(lo, Math.min(hi, want));
  };
  const down = rows.map((_, i) => i).sort((a, b) => pos[a] - pos[b]);
  for (let i = 0; i < 4; i++) {
    for (const r of [...down].reverse()) settle(r);
    for (const r of down) settle(r);
  }
  return new Map(order.flat().map((c) => [c, pos[c.row] + c.dy]));
}

// ---------------------------------------------------------------- estimates for nodes not drawn yet

const HEADER = 34;
const PAD = 22;

function estimateSize(n: GNode) {
  const pads = getPads(n);
  return { w: 235, h: HEADER + PAD * (pads.inputs.length + pads.outputs.length) + 40 };
}

/** Outputs are drawn above inputs. */
function estimatePadY(n: GNode, pad: string, side: "source" | "target") {
  const pads = getPads(n);
  const i = side === "source" ? pads.outputs.findIndex((p) => p.id === pad) : pads.outputs.length + pads.inputs.findIndex((p) => p.id === pad);
  return HEADER + PAD * (Math.max(0, i) + 0.5) + (side === "target" ? 40 : 0);
}
