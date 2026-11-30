// "Add HDR10+" on a video encoder: an HDR10+ node between the encoder and the Outputs it feeds,
// measuring the frames the encoder gets.
import type { GEdge, GNode } from "../model/types";
import { HDR10PLUS_FRAMES, HDR10PLUS_IN, HDR10PLUS_OUT, newHdr10PlusData } from "../nodes/defs";

const edgeId = (s: string, sh: string, t: string, th: string) => `e-${s}.${sh}-${t}.${th}`;

/** Video encoders can get an HDR10+ node (when none is wired to them yet). */
export function canAddHdr10Plus(nodes: GNode[], edges: GEdge[], id: string): boolean {
  const n = nodes.find((x) => x.id === id);
  if (n?.data.kind !== "encoder" || n.data.media !== "video") return false;
  return !edges.some((e) => e.source === id && nodes.find((x) => x.id === e.target)?.data.kind === "hdr10plus");
}

/**
 * The encoder's wires to Outputs go through the new node instead (same Output slots, so the
 * stream order stays), and its frames input also feeds the node's "frames" pad.
 */
export function insertHdr10Plus(nodes: GNode[], edges: GEdge[], encoderId: string, newId: (kind: string) => string): { nodes: GNode[]; edges: GEdge[]; id?: string } {
  const enc = nodes.find((n) => n.id === encoderId);
  if (!enc || !canAddHdr10Plus(nodes, edges, encoderId)) return { nodes, edges };
  const id = newId("hdr10plus");
  const node: GNode = { id, position: { x: enc.position.x + 280, y: enc.position.y + 40 }, data: newHdr10PlusData() };
  const isMuxer = (t: string) => nodes.find((n) => n.id === t)?.data.kind === "muxer";
  const toOutputs = edges.filter((e) => e.source === encoderId && isMuxer(e.target));
  const kept = edges.filter((e) => !toOutputs.includes(e));
  const added: GEdge[] = [{ id: edgeId(encoderId, "out", id, HDR10PLUS_IN), source: encoderId, sourceHandle: "out", target: id, targetHandle: HDR10PLUS_IN }];
  for (const e of toOutputs) {
    added.push({ id: edgeId(id, HDR10PLUS_OUT, e.target, e.targetHandle ?? ""), source: id, sourceHandle: HDR10PLUS_OUT, target: e.target, targetHandle: e.targetHandle });
  }
  const frames = edges.find((e) => e.target === encoderId && e.targetHandle === "in");
  if (frames) {
    added.push({ id: edgeId(frames.source, frames.sourceHandle ?? "", id, HDR10PLUS_FRAMES), source: frames.source, sourceHandle: frames.sourceHandle, target: id, targetHandle: HDR10PLUS_FRAMES });
  }
  return { nodes: [...nodes, node], edges: [...kept, ...added], id };
}
