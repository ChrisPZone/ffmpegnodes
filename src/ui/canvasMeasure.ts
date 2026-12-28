import type { ReactFlowInstance } from "@xyflow/react";
import type { Measure } from "../model/arrange";

/** Sizes and pad positions of the nodes as React Flow has drawn them (undefined before that). */
export function canvasMeasure(rf: Pick<ReactFlowInstance, "getInternalNode">): Measure {
  return {
    size: (id) => {
      const m = rf.getInternalNode(id)?.measured;
      return m?.width && m.height ? { w: m.width, h: m.height } : undefined;
    },
    padY: (id, pad, side) => {
      const h = rf.getInternalNode(id)?.internals.handleBounds?.[side]?.find((x) => x.id === pad);
      return h && h.y + h.height / 2;
    },
  };
}
