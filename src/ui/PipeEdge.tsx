import { BaseEdge, EdgeLabelRenderer, getBezierPath, type Edge, type EdgeProps } from "@xyflow/react";
import type { Domain } from "../model/types";
import { useDerived } from "./derived";

export interface PipeEdgeData extends Record<string, unknown> {
  media: string;
  domain: Domain;
  label?: string;
  conversion?: string;
  severity?: "error" | "warning";
}

export type PipeEdge = Edge<PipeEdgeData, "pipe">;

export function PipeEdgeView(props: EdgeProps<PipeEdge>) {
  const { sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data, selected, markerEnd } = props;
  const [path, lx, ly] = getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition });
  const media = data?.media ?? "any";
  const domain = data?.domain ?? "frames";
  // wires into a disabled Output, or into nodes that only feed one
  const inactive = useDerived().inactive.has(props.target);
  const text = [data?.label, data?.conversion ? `⚠ ${data.conversion}` : ""].filter(Boolean).join("  ");
  return (
    <>
      <BaseEdge
        path={path}
        markerEnd={markerEnd}
        className={`pipe media-${media} ${domain} ${selected ? "selected" : ""} ${data?.severity ? `sev-${data.severity}` : ""} ${inactive ? "inactive" : ""}`}
      />
      {text && (
        <EdgeLabelRenderer>
          <div
            className={`edge-label ${data?.conversion ? "conversion" : ""}`}
            style={{ transform: `translate(-50%, -50%) translate(${lx}px, ${ly}px)` }}
          >
            {text}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
}

export const edgeTypes = { pipe: PipeEdgeView };
