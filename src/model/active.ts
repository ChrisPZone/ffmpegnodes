// Disabled Outputs: what is left of the graph when they don't run. Pure, like resolveEncoders.
import type { Graph, MuxerNodeData } from "./types";

const isDisabledMuxer = (d: { kind: string }) => d.kind === "muxer" && !!(d as MuxerNodeData).disabled;

/**
 * The graph without disabled Outputs and the nodes that only feed them (see inactiveNodes),
 * with their wires. Shared nodes stay. Idempotent.
 */
export function activeGraph<G extends Graph>(g: G): G {
  const off = inactiveNodes(g);
  if (!off.size) return g;
  return { ...g, nodes: g.nodes.filter((n) => !off.has(n.id)), edges: g.edges.filter((e) => !off.has(e.target) && !off.has(e.source)) };
}

/**
 * Disabled Outputs plus every node whose wires lead only to disabled Outputs (an encoder, its
 * parameters node, filters and inputs used just for them). Nodes that reach no Output at all
 * are not included: they are unconnected, not switched off.
 */
export function inactiveNodes(g: Graph): Set<string> {
  const disabled = new Set(g.nodes.filter((n) => isDisabledMuxer(n.data)).map((n) => n.id));
  if (!disabled.size) return disabled;
  const enabled = new Set(g.nodes.filter((n) => n.data.kind === "muxer" && !disabled.has(n.id)).map((n) => n.id));
  const out = new Map<string, string[]>();
  for (const e of g.edges) out.set(e.source, [...(out.get(e.source) ?? []), e.target]);

  // which kinds of Output (enabled / disabled) each node eventually feeds
  const memo = new Map<string, { on: boolean; off: boolean }>();
  const reach = (id: string, stack: Set<string>): { on: boolean; off: boolean } => {
    const known = memo.get(id);
    if (known) return known;
    if (enabled.has(id)) return { on: true, off: false };
    if (disabled.has(id)) return { on: false, off: true };
    if (stack.has(id)) return { on: false, off: false }; // a loop: refused by connections anyway
    stack.add(id);
    const r = { on: false, off: false };
    for (const t of out.get(id) ?? []) {
      const x = reach(t, stack);
      r.on ||= x.on;
      r.off ||= x.off;
    }
    stack.delete(id);
    memo.set(id, r);
    return r;
  };
  const inactive = new Set(disabled);
  for (const n of g.nodes) {
    const r = reach(n.id, new Set());
    if (r.off && !r.on) inactive.add(n.id);
  }
  return inactive;
}
