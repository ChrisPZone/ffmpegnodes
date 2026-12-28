// An AI's answer (or any command) → changes to the editor graph, instead of new nodes next to it.
//
// The graph's own command and the new one go through the same importer, and only what differs
// between the two imports is applied. So whatever the importer writes differently from the drawn
// graph (UI choices, Selectors, shared parameters, automatic names …) differs on neither side and
// stays as it is. Pure: probes and filter help come in like in buildImportGraph.
//
// "base" is the graph's own command imported, "next" the new command imported.
import { resolveEncoders } from "../model/encoders";
import { activeGraph } from "../model/active";
import { copyIndex, drawnId, SELECTOR_FRAMES, SELECTOR_IN, SELECTOR_PACKETS, selectorPick } from "../model/selectors";
import type { EncoderParamsNodeData, FilterNodeData, GEdge, GNode, Graph, InputNodeData, InputOptions, MuxerNodeData, MuxSlot, NodeData, ParamValue, ParamValues } from "../model/types";
import { getPads, HDR10PLUS_FRAMES, HDR10PLUS_IN, normalizeMuxerSlots, PARAMS_PAD, parseInputPad } from "../nodes/defs";
import { getEncoderSchema, withDefaults } from "../nodes/defs/encoders";
import { filterDefOf } from "../nodes/defs/generic";
import { serialize, type SerializeResult } from "../serializer";
import { buildImportGraph, commandFilterNames, NAMES_DROPPED, type ImportContext, type ImportResult, type ImportTrace } from "./build";
import { describeChanges, type MergeChange } from "./mergeChanges";
import { parseArgs, type ImportNote, type ParsedCommand } from "./parseArgs";

export type { MergeChange } from "./mergeChanges";

export interface MergeResult {
  /** The changed graph; the graph as it was when `blocked`. */
  graph: Graph;
  changes: MergeChange[];
  notes: ImportNote[];
  /** Why the command can't be merged. */
  blocked?: string;
}

type Ctx = Pick<ImportContext, "help" | "caps" | "probes" | "probeErrors">;
type NewId = (kind: string) => string;

class Blocked extends Error {}
const BATCH = "The command reads another file, but this Input is a batch. Change the batch list yourself.";
const COPIES = "A Selector repeats part of the graph for every stream it picks, and this command changes those copies differently.";

/** Filters of the graph's own command, whose help the merge needs. */
export function graphFilterNames(g: Graph): string[] {
  try {
    return commandFilterNames(parseArgs(serialize(g, { instanceIds: true }).args));
  } catch {
    return [];
  }
}

export function mergeIntoGraph(graph: Graph, cmd: ParsedCommand, ctx: Ctx, newId: NewId): MergeResult {
  const next = buildImportGraph(cmd, { ...ctx, existing: undefined, separateParams: true }, newId);
  const notes = next.notes.filter((n) => n.text !== NAMES_DROPPED);
  let g = graph;
  try {
    checkGraph(serialize(graph, { instanceIds: true }));
    const unread = cmd.inputs.findIndex((_, k) => !ctx.probes[k]);
    if (unread >= 0) throw new Blocked(`Can't read ${cmd.inputs[unread].path}, so its streams are unknown.`);
    if (notes.some((n) => n.level === "error")) throw new Blocked("Parts of the command can't be read, so it can't be compared with the graph.");
    const names = new Map(Object.entries(next.trace.instances));
    // The first pass keeps the drawn nodes' own settings where it can. The second reads the result
    // back and writes the command's values where that wasn't enough; the third only checks.
    let rest: string[] = [];
    for (const strict of [false, true, true]) {
      const r = new Merge(g, next, names, ctx, strict).run();
      rest = r.differences;
      if (!rest.length) break;
      if (strict && g !== graph && r.graph === g) break;
      g = r.graph;
    }
    if (rest.length) rest = new Merge(g, next, names, ctx, true).run().differences;
    for (const d of rest) notes.push({ level: "warning", text: `The merged graph's command still differs: ${d}.` });
    notes.push(...disabledOutputNotes(graph, g));
    return { graph: g, changes: describeChanges(graph, g), notes };
  } catch (e) {
    if (!(e instanceof Blocked)) throw e;
    // the merged graph itself has a problem; it shows up in Problems like any other
    if (g !== graph) {
      notes.push({ level: "warning", text: `The merged graph can't be checked against the command. ${e.message}` });
      return { graph: g, changes: describeChanges(graph, g), notes };
    }
    return { graph, changes: [], notes, blocked: e.message };
  }
}

/**
 * A disabled Output is in neither command, but it can share filters, encoders or parameters with
 * the others. Those change for both, like when they are edited by hand; the review says so.
 */
function disabledOutputNotes(before: Graph, after: Graph): ImportNote[] {
  if (before === after) return [];
  const upstream = (g: Graph, id: string) => {
    const seen = new Set([id]);
    const wires: string[] = [];
    for (const todo = [id]; todo.length; ) {
      const at = todo.pop()!;
      for (const e of g.edges) {
        if (e.target !== at) continue;
        wires.push(`${e.source}.${e.sourceHandle}>${e.target}.${e.targetHandle}`);
        if (!seen.has(e.source)) todo.push(e.source);
        seen.add(e.source);
      }
    }
    return { wires: wires.sort(), nodes: g.nodes.filter((n) => seen.has(n.id)).map((n) => [n.id, n.data] as const) };
  };
  return before.nodes.flatMap((m): ImportNote[] => {
    if (m.data.kind !== "muxer" || !m.data.disabled) return [];
    const [a, b] = [upstream(before, m.id), upstream(after, m.id)];
    if (same(a.wires, b.wires) && a.nodes.length === b.nodes.length && a.nodes.every(([id, d]) => b.nodes.some(([i, x]) => i === id && x === d))) return [];
    const name = m.data.autoName ? "with an automatic name" : m.data.path;
    return [{ level: "warning", text: `The disabled Output ${name} shares nodes that change, so it changes too.` }];
  });
}

/** The graph's own command must be complete to compare with. */
function checkGraph(ser: SerializeResult) {
  const problem = ser.diagnostics.find((d) => d.severity === "error");
  if (problem) throw new Blocked(`The graph has a problem to fix first: ${problem.message}`);
  if (!ser.outputs.length) throw new Blocked("The graph has no Output with streams to compare with.");
}

// ---------------------------------------------------------------- comparing

const samePath = (a: string, b: string) => a.trim().replace(/\\/g, "/") === b.trim().replace(/\\/g, "/");
const sorted = (o: object) => Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function filterParams(d: FilterNodeData): ParamValues {
  return { ...Object.fromEntries((filterDefOf(d)?.params ?? []).map((p) => [p.name, p.default])), ...d.params };
}
const filterKind = (d: FilterNodeData) => `${d.defId}:${d.generic?.name ?? ""}`;
const filterKey = (d: FilterNodeData) => JSON.stringify([filterKind(d), sorted(filterParams(d))]);
const paramsKey = (d: EncoderParamsNodeData) => JSON.stringify([d.media, d.codec, sorted(withDefaults(getEncoderSchema(d.codec, d.media), d.params)), d.extra]);
/** ffmpeg's filter name, also when one side is a generic node. */
const ffName = (d: FilterNodeData) => filterDefOf(d)?.ffName ?? d.generic?.name ?? d.defId;

/** `was` → `now`, as [name, value] pairs; undefined: gone. */
function changedKeys(was: Record<string, unknown>, now: Record<string, unknown>): string[] {
  return [...new Set([...Object.keys(was), ...Object.keys(now)])].filter((k) => !same(was[k], now[k]));
}

const isFilter = (n: GNode | undefined): n is GNode<FilterNodeData> => n?.data.kind === "filter";

/** One imported command with quick lookups. */
class Side {
  nodes: Map<string, GNode>;
  edges: GEdge[];
  constructor(
    g: Graph,
    public trace: ImportTrace,
  ) {
    this.nodes = new Map(g.nodes.map((n) => [n.id, n]));
    this.edges = g.edges.map((e) => ({ ...e }));
  }
  filters = () => [...this.nodes.values()].filter(isFilter);
  into = (id: string, pad: string) => this.edges.find((e) => e.target === id && e.targetHandle === pad);
  outOf = (id: string) => this.edges.filter((e) => e.source === id);
  data = <D extends NodeData>(id: string) => this.nodes.get(id)!.data as D;

  /** Takes out unnamed filters the serializer writes itself (libplacebo in front of a Vulkan encoder). */
  dropOwn(own: Set<string>) {
    for (const n of this.filters()) {
      if (this.trace.instances[n.id] || !own.has(filterKey(n.data))) continue;
      const e = this.edges.find((x) => x.target === n.id);
      if (!e) continue;
      for (const o of this.outOf(n.id)) Object.assign(o, { source: e.source, sourceHandle: e.sourceHandle });
      this.edges.splice(this.edges.indexOf(e), 1);
      this.nodes.delete(n.id);
    }
  }
}

/** One stream of an Output in an import. */
interface Stream {
  slot: MuxSlot;
  media: string;
  /** Encoder node, or undefined for a copy. */
  enc?: string;
  params?: string;
  /** The wire that brings frames to the encoder, or packets to the Output. */
  from?: { node: string; pad: string };
}

function streamsOf(s: Side, muxId: string): Stream[] {
  return s.data<MuxerNodeData>(muxId).slots.flatMap((slot): Stream[] => {
    const e = s.into(muxId, slot.id);
    const src = e && s.nodes.get(e.source);
    if (!e || !src) return [];
    if (src.data.kind !== "encoder") {
      const media = getPads(src).outputs.find((p) => p.id === e.sourceHandle)?.type.media ?? "any";
      return [{ slot, media, from: { node: e.source, pad: e.sourceHandle ?? "" } }];
    }
    const f = s.into(src.id, "in");
    return [{ slot, media: src.data.media, enc: src.id, params: s.into(src.id, PARAMS_PAD)?.source, from: f && { node: f.source, pad: f.sourceHandle ?? "" } }];
  });
}

/** A drawn node's filters in the base import, in chain order, and their counterparts. */
interface Unit {
  /** Id in the resolved graph (a copy has "~k"). */
  id: string;
  base: string[];
  /** Filled by matchFilters: the same filters in the new command; undefined when the node goes. */
  next?: string[];
}

/** An encoder of the graph and one Output slot it feeds. */
interface Use {
  enc: string;
  /** The pad the packets go to: the slot, or the HDR10+ node in front of it. */
  node: string;
  pad: string;
  slot: string;
  base: Stream;
  next: Stream;
}

interface Loc {
  node: string;
  pad: string;
}
const locKey = (l: Loc | undefined) => (l ? `${l.node}|${l.pad}` : "");

// ---------------------------------------------------------------- the merge

class Merge {
  private nodes: Map<string, GNode>;
  private edges: GEdge[];
  private oldEdges: GEdge[];
  private resolved: Graph;
  private ser: SerializeResult;
  private base: Side;
  private next: Side;
  private units: Unit[] = [];
  /** Base filter → unit and new filter → unit, for units that stay. */
  private unitOfBase = new Map<string, Unit>();
  private unitOfNext = new Map<string, Unit>();
  /** New Input → base index, and the graph's Input per index. */
  private inputOfNext = new Map<string, number>();
  private touched = false;
  private diffs = new Set<string>();

  constructor(
    private graph: Graph,
    next: ImportResult,
    /** New filter → "@" name; a merge adds the names of the nodes it creates. */
    private names: Map<string, string>,
    ctx: Ctx,
    private strict: boolean,
  ) {
    this.nodes = new Map(graph.nodes.map((n) => [n.id, n]));
    this.edges = graph.edges.map((e) => ({ ...e }));
    this.oldEdges = graph.edges;
    this.resolved = activeGraph(resolveEncoders(graph));
    this.ser = serialize(graph, { instanceIds: true });
    checkGraph(this.ser);
    const probes = this.ser.inputOrder.map((id) => (this.node(id).data as InputNodeData).probe);
    let k = 0;
    const base = buildImportGraph(parseArgs(this.ser.args), { help: ctx.help, caps: ctx.caps, probes, separateParams: true }, (kind) => `base-${kind}-${k++}`);
    const unreadable = base.notes.find((n) => n.level === "error");
    if (unreadable) throw new Blocked(`The graph's own command can't be read back: ${unreadable.text}`);
    this.base = new Side(base.graph, base.trace);
    this.next = new Side(next.graph, { ...next.trace, instances: Object.fromEntries(names) });
    const own = new Set(this.base.filters().filter((n) => !base.trace.instances[n.id]).map((n) => filterKey(n.data)));
    this.base.dropOwn(own);
    this.next.dropOwn(own);
  }

  run(): { graph: Graph; differences: string[] } {
    this.matchInputs();
    this.matchFilters();
    this.joinRepeated();
    this.changeFilters();
    this.addFilters();
    this.wireFilters();
    this.changeOutputs();
    if (!this.touched) return { graph: this.graph, differences: [...this.diffs] };
    this.followHdr10Plus();
    this.removeUnused();
    for (const n of this.nodes.values()) {
      const d = n.data.kind === "muxer" && normalizeMuxerSlots(n.data, n.id, this.edges);
      if (d) this.nodes.set(n.id, { ...n, data: d });
    }
    const graph = { nodes: [...this.nodes.values()], edges: this.edges };
    placeNew(graph, new Set(this.graph.nodes.map((n) => n.id)));
    return { graph, differences: [...this.diffs] };
  }

  // ---- helpers

  private node(id: string): GNode {
    return this.nodes.get(id)!;
  }
  private set(id: string, data: NodeData) {
    this.nodes.set(id, { ...this.node(id), data });
    this.touched = true;
  }
  private add(id: string, data: NodeData) {
    this.nodes.set(id, { id, position: { x: 0, y: 0 }, data });
    this.touched = true;
  }
  private into(id: string, pad: string): GEdge | undefined {
    return this.edges.find((e) => e.target === id && e.targetHandle === pad);
  }
  private wire(from: Loc | undefined, node: string, pad: string) {
    this.edges = this.edges.filter((e) => !(e.target === node && e.targetHandle === pad));
    if (from) this.edges.push({ id: `e-${from.node}.${from.pad}-${node}.${pad}`, source: from.node, sourceHandle: from.pad, target: node, targetHandle: pad });
    this.touched = true;
  }

  // ---- inputs

  private matchInputs() {
    const base = this.base.trace.inputs.map((id) => this.base.data<InputNodeData>(id));
    const next = this.next.trace.inputs.map((id) => this.next.data<InputNodeData>(id));
    const free = new Set(base.keys());
    const matched = new Map<number, number>();
    const pass = (ok: (b: InputNodeData, n: InputNodeData) => boolean) => {
      next.forEach((n, j) => {
        if (matched.has(j)) return;
        const k = [...free].find((i) => ok(base[i], n));
        if (k === undefined) return;
        free.delete(k);
        matched.set(j, k);
      });
    };
    pass((b, n) => samePath(b.path, n.path) && same(b.options, n.options));
    pass((b, n) => samePath(b.path, n.path));
    // another file in the same place: keep the node when nothing else was added or removed
    if (base.length === next.length) pass(() => true);
    // … or a file with the same kinds of streams
    const media = (d: InputNodeData) => d.probe?.streams.map((s) => s.codec_type).join();
    pass((b, n) => !!b.probe && media(b) === media(n));
    if ([...free].some((k) => (this.node(this.ser.inputOrder[k]).data as InputNodeData).batch?.items.length)) throw new Blocked(BATCH);

    next.forEach((n, j) => {
      const id = this.next.trace.inputs[j];
      const k = matched.get(j);
      if (k === undefined) {
        this.diffs.add(`input ${n.path}`);
        return;
      }
      this.inputOfNext.set(id, k);
      const b = base[k];
      const gid = this.ser.inputOrder[k];
      let d = this.node(gid).data as InputNodeData;
      const opts = changedKeys({ ...b.options }, { ...n.options }) as (keyof InputOptions)[];
      const moved = !samePath(b.path, n.path);
      if (!opts.length && !moved) return;
      this.diffs.add(`the options of ${n.path}`);
      if (opts.length) d = { ...d, options: { ...d.options, ...Object.fromEntries(opts.map((o) => [o, n.options[o]])) } };
      if (moved) {
        if (d.batch?.items.length) throw new Blocked(BATCH);
        d = { ...d, path: n.path };
        delete d.sequence;
      }
      // read with the new options or from the new file
      if (n.probe) d = { ...d, probe: n.probe, probedPath: n.path, probeError: undefined };
      this.set(gid, d);
    });
    for (const k of free) this.diffs.add(`input ${base[k].path}`);
  }

  /** The graph's Input for a new command's Input; a new one is added when it is first used. */
  private inputNode(nextId: string): string {
    const k = this.inputOfNext.get(nextId);
    if (k !== undefined) return this.ser.inputOrder[k];
    if (!this.nodes.has(nextId)) this.add(nextId, this.next.data(nextId));
    return nextId;
  }

  // ---- filters

  private matchFilters() {
    const tag = (id: string) => id.replace(/[^A-Za-z0-9_.~-]/g, "_");
    const byTag = new Map<string, string>();
    for (const n of this.resolved.nodes) if (n.data.kind === "filter") byTag.set(tag(n.id), n.id);
    /** "filter-1.2" → node filter-1, its second filter. */
    const readTag = (t: string | undefined): { id: string; k: number } | undefined => {
      if (!t) return undefined;
      if (byTag.has(t)) return { id: byTag.get(t)!, k: 1 };
      const m = /^(.*)\.(\d+)$/.exec(t);
      return m && byTag.has(m[1]) ? { id: byTag.get(m[1])!, k: Number(m[2]) } : undefined;
    };
    const units = new Map<string, { k: number; id: string }[]>();
    for (const f of this.base.filters()) {
      const t = readTag(this.base.trace.instances[f.id]);
      if (t) units.set(t.id, [...(units.get(t.id) ?? []), { k: t.k, id: f.id }]);
    }
    for (const [id, list] of units) this.units.push({ id, base: list.sort((a, b) => a.k - b.k).map((x) => x.id) });

    // by name, then what is left by filter: an AI may drop the names
    const pairs = new Map<string, string>(); // base → next
    const used = new Set<string>();
    const pair = (b: string, n: string) => {
      pairs.set(b, n);
      used.add(n);
    };
    const nexts = this.next.filters();
    const key = (id: string, s: Side) => filterKey(s.data<FilterNodeData>(id));
    for (const b of this.base.filters()) {
      const name = this.base.trace.instances[b.id];
      const named = nexts.filter((n) => this.next.trace.instances[n.id] === name && !used.has(n.id));
      const n = named.find((x) => filterKey(x.data) === filterKey(b.data)) ?? named.find((x) => ffName(x.data) === ffName(b.data)) ?? named[0];
      if (n) pair(b.id, n.id);
    }
    for (const exact of [true, false]) {
      for (const b of this.base.filters()) {
        if (pairs.has(b.id)) continue;
        const n = nexts.find((x) => !used.has(x.id) && (exact ? filterKey(x.data) === filterKey(b.data) : ffName(x.data) === ffName(b.data)));
        if (n) pair(b.id, n.id);
      }
    }

    for (const u of this.units) {
      const next = u.base.map((id) => pairs.get(id));
      if (next.some((x) => x === undefined)) continue;
      const list = next as string[];
      // a node that writes several filters stays only when all of them are still the same chain
      const intact =
        list.length === 1 ||
        list.every((id, i) => {
          if (key(id, this.next) !== key(u.base[i], this.base)) return false;
          if (i === list.length - 1) return true;
          const outs = this.next.outOf(id);
          return outs.length === 1 && outs[0].target === list[i + 1];
        });
      if (!intact) continue;
      u.next = list;
      for (const id of u.base) this.unitOfBase.set(id, u);
      for (const id of list) this.unitOfNext.set(id, u);
    }
    for (const u of this.units) if (!u.next) this.diffs.add(`filter ${ffName(this.base.data(u.base[0]))}`);
  }

  /**
   * A command often repeats a filter for every Output (`[0:a]atempo=1.5[a0];[0:a]atempo=1.5[a1]`).
   * New filters that do the same to the same source become one, or the graph's own filter that does
   * it already, so the encoders behind them stay shared. Filters the graph has are never joined.
   */
  private joinRepeated() {
    const key = (n: GNode<FilterNodeData>) => {
      const from = getPads(n).inputs.map((p) => this.next.into(n.id, p.id));
      // a filter without inputs makes its own frames: leave those as they are
      if (!from.length || from.some((e) => !e)) return undefined;
      return JSON.stringify([filterKey(n.data), from.map((e) => [e!.source, e!.sourceHandle])]);
    };
    const drawn = this.copies();
    /** Only the end of a drawn node's filters can feed others, and not a copy of a for-each group. */
    const canFeed = (id: string) => {
      const u = this.unitOfNext.get(id);
      return !u || (u.next!.at(-1) === id && drawn.get(drawnId(u.id))!.length === 1);
    };
    // joining one filter of a chain makes the ones behind it equal
    for (let again = true; again; ) {
      again = false;
      const known = new Map<string, string>();
      const filters = this.next.filters();
      for (const n of [...filters.filter((f) => this.unitOfNext.has(f.id)), ...filters.filter((f) => !this.unitOfNext.has(f.id))]) {
        const k = key(n);
        if (!k || !canFeed(n.id)) continue;
        const first = known.get(k);
        if (!first) known.set(k, n.id);
        else if (!this.unitOfNext.has(n.id)) {
          for (const e of this.next.outOf(n.id)) e.source = first;
          this.next.edges = this.next.edges.filter((e) => e.target !== n.id);
          this.next.nodes.delete(n.id);
          again = true;
        }
      }
    }
  }

  private copies(): Map<string, Unit[]> {
    const m = new Map<string, Unit[]>();
    for (const u of this.units) m.set(drawnId(u.id), [...(m.get(drawnId(u.id)) ?? []), u]);
    return m;
  }

  private changeFilters() {
    for (const [gid, units] of this.copies()) {
      const outcome = units.map((u) => (u.next ? filterKey(this.next.data(u.next[0])) !== filterKey(this.base.data(u.base[0])) && filterKey(this.next.data(u.next[0])) : "gone"));
      if (outcome.every((o) => o === outcome[0]) === false) throw new Blocked(COPIES);
      if (!outcome[0] || outcome[0] === "gone") continue;
      const was = this.base.data<FilterNodeData>(units[0].base[0]);
      const now = this.next.data<FilterNodeData>(units[0].next![0]);
      this.diffs.add(`filter ${ffName(now)}`);
      const old = this.node(gid) as GNode<FilterNodeData>;
      const data = (!this.strict && patchFilter(old.data, was, now)) || { ...now };
      const before = getPads(old);
      const after = getPads({ ...old, data });
      // the pads keep their order; their names may be another node type's
      const rename = (list: "inputs" | "outputs", id: string | null | undefined) => after[list][before[list].findIndex((p) => p.id === id)]?.id;
      this.edges = this.edges.flatMap((e) => {
        if (e.target !== gid && e.source !== gid) return [e];
        const sourceHandle = e.source === gid ? rename("outputs", e.sourceHandle) : e.sourceHandle;
        const targetHandle = e.target === gid ? rename("inputs", e.targetHandle) : e.targetHandle;
        return sourceHandle && targetHandle ? [{ ...e, sourceHandle, targetHandle }] : [];
      });
      this.set(gid, data);
    }
  }

  private addFilters() {
    for (const n of this.next.filters()) {
      if (this.unitOfNext.has(n.id)) continue;
      this.diffs.add(`filter ${ffName(n.data)}`);
      this.add(n.id, n.data);
      this.names.set(n.id, n.id.replace(/[^A-Za-z0-9_.~-]/g, "_"));
    }
    // a filter that lost its name is found by it from now on
    for (const [id, u] of this.unitOfNext) {
      const k = u.next!.indexOf(id);
      this.names.set(id, this.base.trace.instances[u.base[k]]);
    }
  }

  private wireFilters() {
    for (const [gid, units] of this.copies()) {
      if (!units[0].next) continue;
      const count = Math.max(...units.map((u) => getPads(this.next.nodes.get(u.next![0])!).inputs.length));
      for (let i = 0; i < count; i++) {
        const pad = getPads(this.node(gid)).inputs[i]?.id;
        if (!pad) continue;
        const current = this.into(gid, pad);
        const wanted = units.map((u) => {
          const from = (s: Side, id: string) => {
            const p = getPads(s.nodes.get(id)!).inputs[i];
            const e = p && s.into(id, p.id);
            return e && { node: e.source, pad: e.sourceHandle ?? "" };
          };
          const was = from(this.base, u.base[0]);
          const now = from(this.next, u.next![0]);
          if (this.keyOf(this.base, was) === this.keyOf(this.next, now)) return { changed: false, loc: current && { node: current.source, pad: current.sourceHandle ?? "" } };
          return { changed: true, loc: now && this.locate(now, current) };
        });
        if (!wanted.some((w) => w.changed)) continue;
        this.diffs.add(`the input of ${ffName(this.node(gid).data as FilterNodeData)}`);
        if (new Set(wanted.map((w) => locKey(w.loc))).size > 1) throw new Blocked(COPIES);
        this.wire(wanted[0].loc, gid, pad);
      }
    }
    for (const n of this.next.filters()) {
      if (this.unitOfNext.has(n.id)) continue;
      for (const p of getPads(n).inputs) {
        const e = this.next.into(n.id, p.id);
        if (e) this.wire(this.locate({ node: e.source, pad: e.sourceHandle ?? "" }), n.id, p.id);
      }
    }
  }

  // ---- sources

  /** The same text for the same source on both sides. */
  private keyOf(s: Side, from: Loc | undefined): string {
    if (!from) return "";
    const n = s.nodes.get(from.node)!;
    if (n.data.kind === "input") {
      const k = s === this.base ? this.base.trace.inputs.indexOf(n.id) : this.inputOfNext.get(n.id);
      return k === undefined ? `new:${n.id}:${from.pad}` : `input:${k}:${from.pad}`;
    }
    const u = (s === this.base ? this.unitOfBase : this.unitOfNext).get(n.id);
    if (!u) return `${s === this.base ? "gone" : "new"}:${n.id}:${from.pad}`;
    return `node:${u.id}:${getPads(n).outputs.findIndex((p) => p.id === from.pad)}`;
  }

  /** Where a new command's source is in the graph. `replaces`: the wire that brought the stream before. */
  private locate(from: Loc, replaces?: GEdge): Loc {
    const n = this.next.nodes.get(from.node)!;
    if (n.data.kind === "input") return this.streamSource(this.inputNode(n.id), from.pad, replaces);
    const u = this.unitOfNext.get(n.id);
    if (!u) return from;
    const k = getPads(n).outputs.findIndex((p) => p.id === from.pad);
    const node = drawnId(u.id);
    return { node, pad: getPads(this.node(node)).outputs[k]?.id ?? from.pad };
  }

  /** An Input stream: through the Selector that brings it into the graph already, else from the Input. */
  private streamSource(input: string, pad: string, replaces?: GEdge): Loc {
    const p = parseInputPad(pad);
    if (!p) return { node: input, pad };
    const picks = (id: string) => {
      const pick = selectorPick(this.graph, id);
      return pick.input?.id === input && pick.picks.length === 1 && pick.stream?.index === p.streamIndex;
    };
    const out = p.domain === "frames" ? SELECTOR_FRAMES : SELECTOR_PACKETS;
    if (replaces && this.graph.nodes.find((n) => n.id === replaces.source)?.data.kind === "selector" && picks(replaces.source)) return { node: replaces.source, pad: out };
    const direct = this.oldEdges.some((e) => e.source === input && parseInputPad(e.sourceHandle ?? "")?.streamIndex === p.streamIndex);
    if (!direct) {
      const used = (id: string) => this.oldEdges.some((e) => e.source === id);
      const sel = this.graph.nodes.find((n) => n.data.kind === "selector" && used(n.id) && picks(n.id));
      if (sel) return { node: sel.id, pad: out };
    }
    return { node: input, pad };
  }

  // ---- outputs

  /** The Input streams a source comes from, in the base's numbering. */
  private roots(s: Side, from: Loc | undefined, seen = new Set<string>()): string {
    const found = new Set<string>();
    const walk = (l: Loc) => {
      const n = s.nodes.get(l.node);
      if (!n) return;
      if (n.data.kind === "input") {
        const key = this.keyOf(s, l);
        found.add(key.replace(/[fp](\d+)$/, "$1"));
        return;
      }
      if (seen.has(n.id)) return;
      seen.add(n.id);
      for (const e of s.edges) if (e.target === n.id && e.targetHandle !== PARAMS_PAD) walk({ node: e.source, pad: e.sourceHandle ?? "" });
    };
    if (from) walk(from);
    return [...found].sort().join(" ");
  }

  /** New stream index → base stream index. */
  private matchStreams(base: Stream[], next: Stream[]): Map<number, number> {
    const m = new Map<number, number>();
    const free = new Set(base.keys());
    const codec = (s: Side, x: Stream) => (x.params ? s.data<EncoderParamsNodeData>(x.params).codec : "copy");
    const settings = (s: Side, x: Stream) => (x.params ? paramsKey(s.data(x.params)) : "copy");
    const source = (b: Stream, n: Stream) => this.keyOf(this.base, b.from) === this.keyOf(this.next, n.from);
    const root = (b: Stream, n: Stream) => this.roots(this.base, b.from) === this.roots(this.next, n.from);
    const tests: ((b: Stream, n: Stream) => boolean)[] = [
      (b, n) => source(b, n) && settings(this.base, b) === settings(this.next, n),
      (b, n) => root(b, n) && settings(this.base, b) === settings(this.next, n),
      (b, n) => source(b, n) && codec(this.base, b) === codec(this.next, n),
      (b, n) => root(b, n) && codec(this.base, b) === codec(this.next, n),
      source,
      root,
    ];
    // a different stream in the same place, when the Output keeps as many of that kind
    const count = (list: Stream[], media: string) => list.filter((x) => x.media === media).length;
    tests.push((b) => count(base, b.media) === count(next, b.media));
    for (const t of tests) {
      next.forEach((n, j) => {
        if (m.has(j)) return;
        const i = [...free].find((x) => base[x].media === n.media && t(base[x], n));
        if (i === undefined) return;
        free.delete(i);
        m.set(j, i);
      });
    }
    return m;
  }

  /** Every use of an encoder that stays, so shared ones can be split. */
  private uses: Use[] = [];
  /** What each HDR10+ node's stream is in the new command. */
  private hdr10plusTakes = new Map<string, string>();
  /** Parameters nodes by what they hold, for new encoders. */
  private paramsBy = new Map<string, string>();

  private changeOutputs() {
    const base = this.base.trace.outputs;
    const next = this.next.trace.outputs;
    const free = new Set(base.keys());
    const matched = new Map<number, number>();
    const path = (s: Side, id: string) => s.data<MuxerNodeData>(id).path;
    for (const byPath of [true, false]) {
      next.forEach((n, j) => {
        if (matched.has(j)) return;
        if (!byPath && base.length !== next.length) return;
        const i = [...free].find((k) => !byPath || samePath(path(this.base, base[k]), path(this.next, n)));
        if (i === undefined) return;
        free.delete(i);
        matched.set(j, i);
      });
    }
    // renamed while others were added or removed: the Output with the most streams in common
    const score = (i: number, j: number) => {
      const [b, n] = [streamsOf(this.base, base[i]), streamsOf(this.next, next[j])];
      const root = (s: Side, x: Stream) => this.roots(s, x.from);
      const settings = (s: Side, x: Stream) => (x.params ? paramsKey(s.data(x.params)) : "copy");
      return [...this.matchStreams(b, n)].reduce((sum, [y, x]) => sum + (root(this.base, b[x]) !== root(this.next, n[y]) ? 0 : settings(this.base, b[x]) === settings(this.next, n[y]) ? 3 : 1), 0);
    };
    const likely = next
      .flatMap((_, j) => (matched.has(j) ? [] : [...free].map((i) => ({ i, j, score: score(i, j) }))))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score);
    for (const { i, j } of likely) {
      if (!free.has(i) || matched.has(j)) continue;
      free.delete(i);
      matched.set(j, i);
    }
    for (const i of free) {
      const id = this.ser.outputs[i].nodeId;
      this.diffs.add(`output ${path(this.base, base[i])}`);
      this.nodes.delete(id);
      this.edges = this.edges.filter((e) => e.target !== id);
      this.touched = true;
    }
    const later: (() => void)[] = [];
    next.forEach((n, j) => {
      const i = matched.get(j);
      if (i === undefined) {
        const d = this.next.data<MuxerNodeData>(n);
        this.diffs.add(`output ${d.path}`);
        this.add(n, d);
        const streams = streamsOf(this.next, n);
        later.push(() => streams.forEach((s) => this.newStream(s, n, s.slot.id)));
        return;
      }
      this.changeOutputFields(this.ser.outputs[i].nodeId, this.base.data(base[i]), this.next.data(n));
      later.push(this.changeStreams(i, base[i], n));
    });
    this.changeEncoders();
    for (const f of later) f();
  }

  private changeOutputFields(gid: string, was: MuxerNodeData, now: MuxerNodeData) {
    const patch: Partial<MuxerNodeData> = {};
    if (!samePath(was.path, now.path)) Object.assign(patch, { path: now.path, autoName: undefined });
    for (const k of ["format", "faststart", "shortest", "overwrite", "startNumber", "singleImage", "metadata"] as const) {
      if (!same(was[k], now[k])) Object.assign(patch, { [k]: now[k] });
    }
    if (!Object.keys(patch).length) return;
    this.diffs.add(`the settings of ${now.path}`);
    this.set(gid, { ...(this.node(gid).data as MuxerNodeData), ...patch });
  }

  /** Matches one Output's streams and changes its slots; returns the wiring to do once the encoders are settled. */
  private changeStreams(index: number, baseId: string, nextId: string): () => void {
    const out = this.ser.outputs[index];
    const gid = out.nodeId;
    const base = streamsOf(this.base, baseId);
    const next = streamsOf(this.next, nextId);
    if (base.length !== out.streams.length) throw new Blocked("The graph's own command can't be read back.");
    const m = this.matchStreams(base, next);
    const slotOf = (i: number) => out.streams[i].slotId;
    const kept = new Set([...m.values()].map(slotOf));
    const d = this.node(gid).data as MuxerNodeData;
    let slots = d.slots.map((s) => ({ ...s }));
    let nextSlot = d.nextSlot;
    const todo: (() => void)[] = [];

    // removed streams; the copies of a for-each slot go together or not at all
    base.forEach((b, i) => {
      if (kept.has(slotOf(i))) return;
      const drawn = drawnId(slotOf(i));
      if ([...kept].some((s) => drawnId(s) === drawn)) throw new Blocked(COPIES);
      this.diffs.add(`a ${b.media} stream of ${out.path}`);
      slots = slots.filter((s) => s.id !== drawn);
      this.wire(undefined, gid, drawn);
    });

    const order: string[] = [];
    const patches = new Map<string, string>();
    next.forEach((n, j) => {
      const i = m.get(j);
      if (i === undefined) {
        const id = `s${nextSlot++}`;
        this.diffs.add(`a ${n.media} stream of ${out.path}`);
        slots.push({ ...n.slot, id });
        order.push(id);
        todo.push(() => this.newStream(n, gid, id));
        return;
      }
      const b = base[i];
      const slot = drawnId(slotOf(i));
      if (!order.includes(slot)) order.push(slot);
      const patch: Partial<MuxSlot> = {};
      for (const k of ["language", "title", "disposition", "tag"] as const) if (b.slot[k] !== n.slot[k]) patch[k] = n.slot[k];
      const text = JSON.stringify(patch);
      if ((patches.get(slot) ?? text) !== text) throw new Blocked(COPIES);
      patches.set(slot, text);
      if (Object.keys(patch).length) {
        this.diffs.add(`a ${n.media} stream of ${out.path}`);
        slots = slots.map((s) => (s.id === slot ? { ...s, ...patch } : s));
      }
      this.keepStream(b, n, out.streams[i].source, gid, slot, copyIndex(slotOf(i)) > 0, todo);
    });

    // the copies of a for-each slot always follow each other in the order the Selector picks them
    const written = order.flatMap((slot) => {
      const own = [...m.values()].filter((i) => drawnId(slotOf(i)) === slot).sort((a, b) => a - b);
      return own.length ? own.map(slotOf) : [slot];
    });
    let fresh = d.nextSlot;
    const asked = next.map((_, j) => (m.has(j) ? slotOf(m.get(j)!) : `s${fresh++}`));
    if (!same(written, asked)) throw new Blocked(COPIES);

    // order: slots the command doesn't have (an unmatched Selector, the spare) stay behind the one before them
    const drawnOrder = d.slots.map((s) => s.id);
    const now = slots.map((s) => s.id).filter((id) => order.includes(id));
    if (!same(now, order)) {
      this.diffs.add(`the stream order of ${out.path}`);
      const list = [...order];
      for (const s of slots) {
        if (list.includes(s.id)) continue;
        const before = drawnOrder.slice(0, drawnOrder.indexOf(s.id)).reverse().find((id) => list.includes(id));
        list.splice(before ? list.indexOf(before) + 1 : 0, 0, s.id);
      }
      slots = list.map((id) => slots.find((s) => s.id === id)!);
    }
    if (!same(slots, d.slots)) this.set(gid, { ...(this.node(gid).data as MuxerNodeData), slots, nextSlot });
    return () => todo.forEach((f) => f());
  }

  /** Where an Output slot takes its packets: the slot, or the HDR10+ node in front of it. */
  private packetsInto(mux: string, slot: string): Loc {
    const e = this.into(mux, slot);
    return e && this.nodes.get(e.source)?.data.kind === "hdr10plus" ? { node: e.source, pad: HDR10PLUS_IN } : { node: mux, pad: slot };
  }

  private keepStream(b: Stream, n: Stream, source: SerializeResult["jobs"][number]["source"], mux: string, slot: string, copy: boolean, todo: (() => void)[]) {
    const to = this.packetsInto(mux, slot);
    if (to.node !== mux) {
      // one HDR10+ node can feed several Outputs, but it takes one stream
      const wants = `${this.keyOf(this.next, n.from)}#${n.params ? paramsKey(this.next.data(n.params)) : "copy"}`;
      if ((this.hdr10plusTakes.get(to.node) ?? wants) !== wants) throw new Blocked("Outputs that share an HDR10+ node now need different streams.");
      this.hdr10plusTakes.set(to.node, wants);
    }
    if (b.enc && n.enc && source.kind === "encode") {
      this.uses.push({ enc: drawnId(source.encoderId), node: to.node, pad: to.pad, slot: `${mux}|${slot}`, base: b, next: n });
      return;
    }
    if (!b.enc && !n.enc && this.keyOf(this.base, b.from) === this.keyOf(this.next, n.from)) return;
    if (copy || this.ser.outputs.some((o) => o.nodeId === mux && o.streams.some((s) => s.slotId !== slot && drawnId(s.slotId) === slot))) throw new Blocked(COPIES);
    this.diffs.add(`a ${n.media} stream`);
    if (n.enc) todo.push(() => this.newStream(n, to.node, to.pad));
    else todo.push(() => this.wire(n.from && this.locate(n.from, this.into(to.node, to.pad)), to.node, to.pad));
  }

  /** Wires a stream of the new command that has no counterpart, from an encoder that makes it already or a new one. */
  private newStream(s: Stream, node: string, pad: string) {
    if (!s.enc) {
      if (s.from) this.wire(this.locate(s.from, this.into(node, pad)), node, pad);
      return;
    }
    const from = s.from && this.locate(s.from);
    const params = this.paramsFor(this.next.data(s.params!), s.params!);
    const known = from && this.encoderOf(from, params, node);
    if (!known) {
      this.add(s.enc, this.next.data(s.enc));
      this.wire(from, s.enc, "in");
      this.wire({ node: params, pad: PARAMS_PAD }, s.enc, PARAMS_PAD);
    }
    this.wire({ node: known ?? s.enc, pad: "out" }, node, pad);
  }

  /** An encoder that gets these frames and settings and can feed another Output too; not one that `node` takes already. */
  private encoderOf(from: Loc, params: string, node: string): string | undefined {
    const feeds = (id: string) => this.edges.some((e) => e.source === id && e.target === node);
    return this.edges.find((e) => {
      if (e.source !== from.node || (e.sourceHandle ?? "") !== from.pad || e.targetHandle !== "in") return false;
      return this.nodes.get(e.target)?.data.kind === "encoder" && this.into(e.target, PARAMS_PAD)?.source === params && !feeds(e.target);
    })?.target;
  }

  /** A parameters node with these settings: one the command already uses, or a new one. */
  private paramsFor(d: EncoderParamsNodeData, id: string): string {
    const key = paramsKey(d);
    const known = this.paramsBy.get(key);
    if (known) return known;
    this.add(id, d);
    this.paramsBy.set(key, id);
    return id;
  }

  private changeEncoders() {
    // ---- the encoder's frames
    const settled: { enc: string; use: Use }[] = [];
    for (const enc of new Set(this.uses.map((u) => u.enc))) {
      const uses = this.uses.filter((u) => u.enc === enc);
      const current = this.into(enc, "in");
      const now: Loc | undefined = current && { node: current.source, pad: current.sourceHandle ?? "" };
      const oldParams = this.into(enc, PARAMS_PAD);
      const bySlot = new Map<string, { loc: Loc | undefined; changed: boolean; settings: string; use: Use }>();
      for (const u of uses) {
        const changed = this.keyOf(this.base, u.base.from) !== this.keyOf(this.next, u.next.from);
        const loc = changed ? u.next.from && this.locate(u.next.from, current) : now;
        const was = paramsKey(this.base.data(u.base.params!));
        const will = paramsKey(this.next.data(u.next.params!));
        const settings = was === will ? "" : will;
        const other = bySlot.get(u.slot);
        if (other && (locKey(other.loc) !== locKey(loc) || other.settings !== settings)) throw new Blocked(COPIES);
        if (!other) bySlot.set(u.slot, { loc, changed, settings, use: u });
      }
      // Outputs that share an encoder but now need different ones get their own
      const groups = new Map<string, { loc: Loc | undefined; changed: boolean; uses: Use[] }>();
      for (const s of bySlot.values()) {
        const k = `${locKey(s.loc)}#${s.settings}`;
        const g = groups.get(k) ?? { loc: s.loc, changed: s.changed, uses: [] };
        g.uses.push(s.use);
        groups.set(k, g);
      }
      const list = [...groups.entries()].sort(([a], [b]) => Number(b === `${locKey(now)}#`) - Number(a === `${locKey(now)}#`));
      list.forEach(([, g], i) => {
        let id = enc;
        if (i > 0) {
          id = g.uses[0].next.enc!;
          this.add(id, this.node(enc).data);
          if (oldParams) this.wire({ node: oldParams.source, pad: PARAMS_PAD }, id, PARAMS_PAD);
          for (const u of g.uses) this.wire({ node: id, pad: "out" }, u.node, u.pad);
        }
        if (g.changed || i > 0) {
          this.diffs.add("the frames of an encoder");
          this.wire(g.loc, id, "in");
        }
        settled.push({ enc: id, use: g.uses[0] });
      });
    }

    // ---- the parameters nodes
    const byParams = new Map<string, typeof settled>();
    for (const s of settled) {
      const p = this.into(s.enc, PARAMS_PAD)?.source;
      if (p) byParams.set(p, [...(byParams.get(p) ?? []), s]);
    }
    for (const [pid, list] of byParams) {
      const old = this.node(pid).data as EncoderParamsNodeData;
      const outcomes = new Map<string, typeof settled>();
      for (const s of list) {
        const will = paramsKey(this.next.data(s.use.next.params!));
        const k = will === paramsKey(this.base.data(s.use.base.params!)) ? "" : will;
        outcomes.set(k, [...(outcomes.get(k) ?? []), s]);
      }
      // the node keeps the encoders that didn't change
      const order = [...outcomes.entries()].sort(([a], [b]) => Number(b === "") - Number(a === ""));
      order.forEach(([k, users], i) => {
        const { base, next } = users[0].use;
        const now = this.next.data<EncoderParamsNodeData>(next.params!);
        if (!k) {
          this.paramsBy.set(paramsKey(now), pid);
          return;
        }
        this.diffs.add(`the settings of ${now.codec}`);
        const data = patchParams(old, this.base.data(base.params!), now, this.strict);
        if (i === 0) this.set(pid, data);
        else {
          this.add(next.params!, data);
          for (const u of users) this.wire({ node: next.params!, pad: PARAMS_PAD }, u.enc, PARAMS_PAD);
        }
        this.paramsBy.set(paramsKey(now), i === 0 ? pid : next.params!);
      });
    }
  }

  // ---- what the command doesn't show

  /** HDR10+ measures the encoder's frames: when a filter now sits in front of the encoder, it measures behind it. */
  private followHdr10Plus() {
    for (const n of this.nodes.values()) {
      if (n.data.kind !== "hdr10plus") continue;
      const at = (edges: GEdge[], id: string | undefined, pad: string) => edges.find((e) => e.target === id && e.targetHandle === pad);
      const oldFrames = at(this.oldEdges, n.id, HDR10PLUS_FRAMES);
      const oldIn = at(this.oldEdges, at(this.oldEdges, n.id, HDR10PLUS_IN)?.source, "in");
      if (!oldFrames || !oldIn || oldFrames.source !== oldIn.source || oldFrames.sourceHandle !== oldIn.sourceHandle) continue;
      const now = this.into(this.into(n.id, HDR10PLUS_IN)?.source ?? "", "in");
      const frames = this.into(n.id, HDR10PLUS_FRAMES);
      if (!now || (frames && frames.source === now.source && frames.sourceHandle === now.sourceHandle)) continue;
      this.wire({ node: now.source, pad: now.sourceHandle ?? "" }, n.id, HDR10PLUS_FRAMES);
    }
  }

  /** Removes nodes that fed something before and feed nothing now. Previews on them move upstream. */
  private removeUnused() {
    const feeds = (edges: GEdge[], id: string) => edges.some((e) => e.source === id && this.graph.nodes.concat([...this.nodes.values()]).find((n) => n.id === e.target)?.data.kind !== "preview");
    const fresh = (id: string) => !this.graph.nodes.some((n) => n.id === id);
    for (let again = true; again; ) {
      again = false;
      for (const n of [...this.nodes.values()]) {
        if (n.data.kind === "muxer" || n.data.kind === "preview" || feeds(this.edges, n.id)) continue;
        if (!fresh(n.id) && !feeds(this.oldEdges, n.id)) continue;
        // a new filter whose output the command throws away stays out as well
        const up = this.edges.find((e) => e.target === n.id && e.targetHandle !== PARAMS_PAD && e.targetHandle !== SELECTOR_IN);
        for (const e of this.edges) {
          if (e.source !== n.id || !up) continue;
          e.source = up.source;
          e.sourceHandle = up.sourceHandle;
          e.id = `e-${e.source}.${e.sourceHandle}-${e.target}.${e.targetHandle}`;
        }
        this.edges = this.edges.filter((e) => e.source !== n.id && e.target !== n.id);
        this.nodes.delete(n.id);
        again = true;
      }
    }
  }
}

/** The drawn filter with the changed params set, or undefined when it doesn't hold them the way the import does. */
function patchFilter(drawn: FilterNodeData, was: FilterNodeData, now: FilterNodeData): FilterNodeData | undefined {
  if (filterKind(drawn) !== filterKind(was) || filterKind(was) !== filterKind(now)) return undefined;
  const [d, a, b] = [filterParams(drawn), filterParams(was), filterParams(now)];
  const keys = changedKeys(a, b);
  if (keys.some((k) => String(d[k] ?? "") !== String(a[k] ?? ""))) return undefined;
  const params = { ...drawn.params };
  for (const k of keys) {
    if (b[k] === undefined) delete params[k];
    else params[k] = b[k];
  }
  return { ...drawn, params };
}

/** The drawn parameters with what changed between the two commands. */
function patchParams(drawn: EncoderParamsNodeData, was: EncoderParamsNodeData, now: EncoderParamsNodeData, strict: boolean): EncoderParamsNodeData {
  if (strict || drawn.codec !== was.codec || was.codec !== now.codec) return { ...drawn, codec: now.codec, params: now.params, extra: now.extra };
  const schema = getEncoderSchema(now.codec, now.media);
  const [a, b] = [withDefaults(schema, was.params), withDefaults(schema, now.params)];
  const params: Record<string, ParamValue> = { ...drawn.params };
  for (const k of changedKeys(a, b)) params[k] = b[k];
  const name = (k: string) => k.trim().replace(/^-+/, "");
  const extras = (d: EncoderParamsNodeData) => Object.fromEntries(d.extra.map((x) => [name(x.key), x.value]));
  const [xa, xb] = [extras(was), extras(now)];
  let extra = drawn.extra;
  for (const k of changedKeys(xa, xb)) {
    extra = extra.filter((x) => name(x.key) !== k);
    if (k in xb) extra = [...extra, { key: k, value: xb[k] }];
  }
  return { ...drawn, params, extra };
}

// ---------------------------------------------------------------- layout

const BOX = { w: 235, h: 125 };

/** Puts new nodes between what feeds them and what they feed, moved down until they are free. Drawn nodes don't move. */
function placeNew(g: Graph, old: Set<string>) {
  const fresh = new Set(g.nodes.filter((n) => !old.has(n.id) && !n.position.x && !n.position.y).map((n) => n.id));
  if (!fresh.size) return;
  const at = new Map(g.nodes.filter((n) => !fresh.has(n.id)).map((n) => [n.id, n.position]));
  const taken = [...at.values()];
  const bottom = Math.max(0, ...taken.map((p) => p.y));
  const left = Math.min(...taken.map((p) => p.x), Infinity);
  /** Nearest placed node on one side and the number of new nodes up to it. */
  const nearest = (id: string, side: "source" | "target", seen = new Set<string>()): { p: { x: number; y: number }; d: number } | undefined => {
    if (seen.has(id)) return undefined;
    seen.add(id);
    const found = g.edges
      .filter((e) => (side === "source" ? e.target : e.source) === id)
      .flatMap((e) => {
        const p = at.get(e[side]);
        if (p) return [{ p, d: 1 }];
        const r = nearest(e[side], side, seen);
        return r ? [{ p: r.p, d: r.d + 1 }] : [];
      });
    return found.sort((a, b) => a.d - b.d)[0];
  };
  const spots = new Map<string, { x: number; y: number }>();
  for (const id of fresh) {
    const from = nearest(id, "source");
    const to = nearest(id, "target");
    let p: { x: number; y: number };
    if (from && to) p = { x: from.p.x + ((to.p.x - from.p.x) * from.d) / (from.d + to.d), y: (from.p.y + to.p.y) / 2 };
    else if (from) p = { x: from.p.x + from.d * 260, y: from.p.y };
    else if (to) p = { x: to.p.x - to.d * 280, y: to.p.y };
    else p = { x: Number.isFinite(left) ? left : 0, y: bottom + 200 };
    spots.set(id, p);
  }
  // parameters nodes last: they go to the upper left of their encoder, wherever that ended up
  const order = [...g.nodes.filter((n) => n.data.kind !== "encparams"), ...g.nodes.filter((n) => n.data.kind === "encparams")];
  for (const n of order) {
    let p = spots.get(n.id);
    if (!p) continue;
    const enc = n.data.kind === "encparams" && g.nodes.find((x) => g.edges.some((e) => e.source === n.id && e.target === x.id));
    if (enc) p = { x: enc.position.x - 290, y: enc.position.y - 130 };
    const q = { x: Math.round(p.x), y: Math.round(p.y) };
    while (taken.some((t) => Math.abs(t.x - q.x) < BOX.w && Math.abs(t.y - q.y) < BOX.h)) q.y += 40;
    taken.push(q);
    n.position = q;
  }
}
