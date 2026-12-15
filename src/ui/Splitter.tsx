import { useRef } from "react";
import { clampSize, DEFAULT_SIZES, MIN_CANVAS, type Panel, usePanelSizes } from "./panelSizes";

const LABELS: Record<Panel, string> = { palette: "Resize node list", inspector: "Resize inspector", dock: "Resize bottom panel" };
const KEY_STEP = 16;

/** Largest size the panel can take while the canvas keeps MIN_CANVAS. */
function maxSize(panel: Panel, el: HTMLElement): number {
  const { sizes } = usePanelSizes.getState();
  if (panel === "dock") {
    const center = el.parentElement;
    return (center?.clientHeight ?? window.innerHeight) - MIN_CANVAS.height;
  }
  const main = el.parentElement;
  const width = main?.clientWidth ?? window.innerWidth;
  const other = panel === "palette" ? sizes.inspector : sizes.palette;
  return width - other - MIN_CANVAS.width;
}

/**
 * A drag handle on a panel's inner edge. Drag or arrow keys resize, double-click resets.
 * It takes no space: the hit area overlaps the panel border.
 */
export function Splitter({ panel }: { panel: Panel }) {
  const size = usePanelSizes((s) => s.sizes[panel]);
  const setSize = usePanelSizes((s) => s.setSize);
  const drag = useRef<{ start: number; size: number; max: number } | null>(null);
  const vertical = panel !== "dock";
  // dragging toward the canvas grows the palette, toward the edge grows the others
  const sign = panel === "palette" ? 1 : -1;

  const set = (el: HTMLElement, next: number) => setSize(panel, clampSize(panel, next, maxSize(panel, el)));

  return (
    <div
      className={`splitter splitter-${vertical ? "v" : "h"} splitter-${panel}`}
      role="separator"
      aria-orientation={vertical ? "vertical" : "horizontal"}
      aria-label={LABELS[panel]}
      aria-valuenow={size}
      tabIndex={0}
      title={`${LABELS[panel]} (double-click to reset)`}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { start: vertical ? e.clientX : e.clientY, size, max: maxSize(panel, e.currentTarget) };
        document.body.classList.add(vertical ? "resizing-v" : "resizing-h");
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d) return;
        const delta = ((vertical ? e.clientX : e.clientY) - d.start) * sign;
        setSize(panel, clampSize(panel, d.size + delta, d.max));
      }}
      onPointerUp={(e) => {
        drag.current = null;
        e.currentTarget.releasePointerCapture(e.pointerId);
        document.body.classList.remove("resizing-v", "resizing-h");
      }}
      onLostPointerCapture={() => {
        drag.current = null;
        document.body.classList.remove("resizing-v", "resizing-h");
      }}
      onDoubleClick={(e) => set(e.currentTarget, DEFAULT_SIZES[panel])}
      onKeyDown={(e) => {
        const grow = vertical
          ? { ArrowRight: sign, ArrowLeft: -sign }[e.key]
          : { ArrowUp: 1, ArrowDown: -1 }[e.key];
        if (grow) {
          e.preventDefault();
          set(e.currentTarget, size + grow * KEY_STEP);
        } else if (e.key === "Home" || e.key === "Enter") {
          e.preventDefault();
          set(e.currentTarget, DEFAULT_SIZES[panel]);
        }
      }}
    />
  );
}
