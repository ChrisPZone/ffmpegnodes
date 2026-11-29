// The P hotkey: a Preview wired to a node's first video frames output, placed above the node.
import type { GEdge, GNode } from "../model/types";
import { getPads, newPreviewData, padsCompatible, PREVIEW_PAD } from "../nodes/defs";

/**
 * Height of the tallest Preview node: a square or portrait frame (176 px thumbnail). A new node is
 * not measured yet, and a node grows downwards, so this keeps it clear of the node below.
 */
export const PREVIEW_HEIGHT = 256;
const GAP = 24;

/** The first video frames output of a node, which a Preview can show. */
export function previewPad(node: GNode): string | undefined {
  if (node.data.kind === "preview") return undefined;
  return getPads(node).outputs.find((p) => padsCompatible(p.type, { domain: "frames", media: "video" }))?.id;
}

/** New Preview nodes and their wires for each of `ids` that has a video frames output. */
export function previewsFor(nodes: GNode[], ids: string[], newId: (kind: string) => string): { nodes: GNode[]; edges: GEdge[] } {
  const out: { nodes: GNode[]; edges: GEdge[] } = { nodes: [], edges: [] };
  for (const n of nodes) {
    if (!ids.includes(n.id)) continue;
    const pad = previewPad(n);
    if (!pad) continue;
    const id = newId("preview");
    out.nodes.push({ id, position: { x: n.position.x, y: n.position.y - PREVIEW_HEIGHT - GAP }, data: newPreviewData() });
    out.edges.push({ id: `e-${n.id}.${pad}-${id}.${PREVIEW_PAD}`, source: n.id, sourceHandle: pad, target: id, targetHandle: PREVIEW_PAD });
  }
  return out;
}
