// Preview viewer: the frame of a Preview node with wheel zoom, drag to pan and zoom presets.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { PreviewNodeData } from "../model/types";
import { parseTime } from "../serializer";
import { useGraph } from "../store/graph";
import { CliOptionHelp, HelpButton } from "../inspector/HelpPopover";
import { CommitText } from "../inspector/widgets";
import { clampPan, fitView, pixelAt, presetView, screenScale, VIEW_LIMITS, VIEW_WHEEL_STEP, type Size } from "./imageView";
import { closePreview, renderPreview, usePreviews } from "./previews";
import { wheelNotches, zoomAt, type Viewport } from "./wheelZoom";

const PRESETS = [0.5, 1, 2, 4];

/** The preview time as an editable field, shared by the Inspector and the viewer. */
export function PreviewTimeInput({ id, time }: { id: string; time: string }) {
  const updateData = useGraph((s) => s.updateData);
  const bad = !!time.trim() && parseTime(time) === undefined;
  return (
    <span className={`preview-time ${bad ? "bad" : ""}`} title={bad ? "Not a time: use 00:03:45 or 55" : undefined}>
      <CommitText value={time} placeholder="00:03:45 or 55" onCommit={(v) => updateData(id, { time: v.trim() } as Partial<PreviewNodeData>)} />
    </span>
  );
}

export const previewTimeHelp = (
  <HelpButton label="Help for -ss">{() => <CliOptionHelp option="ss" />}</HelpButton>
);

export function PreviewDialogHost() {
  const id = usePreviews((s) => s.openId);
  return id ? <PreviewDialog id={id} /> : null;
}

function PreviewDialog({ id }: { id: string }) {
  const node = useGraph((s) => s.nodes.find((n) => n.id === id));
  const img = usePreviews((s) => s.byId[id]);
  const stageRef = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState<Size>();
  const [view, setView] = useState<Viewport>();
  const [hover, setHover] = useState<{ x: number; y: number }>();
  const fittedFor = useRef("");
  const drag = useRef<{ x: number; y: number; vx: number; vy: number } | undefined>(undefined);
  const [dragging, setDragging] = useState(false);
  const dpr = window.devicePixelRatio || 1;
  const size: Size | undefined = img?.url && img.width && img.height ? { width: img.width, height: img.height } : undefined;

  // stage size
  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => setBox({ width: el.clientWidth, height: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // fit on open and when the frame size changes; keep the view across re-renders of the same size
  useEffect(() => {
    if (!size || !box) return;
    const k = `${size.width}x${size.height}`;
    if (fittedFor.current === k && view) return;
    fittedFor.current = k;
    setView(fitView(size, box));
  }, [size?.width, size?.height, box?.width, box?.height]); // eslint-disable-line react-hooks/exhaustive-deps

  // wheel zoom around the pointer (native listener: React's wheel events are passive)
  useEffect(() => {
    const el = stageRef.current;
    if (!el || !size || !box) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      setView((v) => v && clampPan(zoomAt(v, wheelNotches(e.deltaY, e.deltaMode), VIEW_WHEEL_STEP, e.clientX - r.left, e.clientY - r.top, VIEW_LIMITS), size, box));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [size?.width, size?.height, box?.width, box?.height]); // eslint-disable-line react-hooks/exhaustive-deps

  const fit = () => size && box && setView(fitView(size, box));
  const preset = (scale: number) => size && box && setView((v) => presetView(v ?? fitView(size, box), scale, size, box, dpr));

  // keys: Escape closes, 0 fits, 1/2/4 zoom (not while typing in a field)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        closePreview();
        return;
      }
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      if (e.key === "0") fit();
      else if (e.key === "1" || e.key === "2" || e.key === "4") preset(Number(e.key));
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  useEffect(() => {
    if (!node) closePreview();
  }, [node]);
  if (node?.data.kind !== "preview") return null;
  const d = node.data as PreviewNodeData;

  const stagePoint = (e: React.PointerEvent) => {
    const r = stageRef.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const scale = view ? screenScale(view, dpr) : 0;
  const isFit = !!(view && size && box && Math.abs(view.zoom - fitView(size, box).zoom) < 1e-6);

  return createPortal(
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && closePreview()}>
      <div className="modal preview-viewer" role="dialog" aria-label="Preview">
        <div className="preview-bar">
          <b>Preview</b>
          <span className="preview-zoom-buttons">
            <button className={isFit ? "active" : ""} onClick={fit} title="Fit (0)">Fit</button>
            {PRESETS.map((p) => (
              <button key={p} className={!isFit && Math.abs(scale - p) < 1e-3 ? "active" : ""} onClick={() => preset(p)} title={p >= 1 ? `${p}× (${p})` : `${p * 100}%`}>
                {p >= 1 ? `${p}×` : `${p * 100}%`}
              </button>
            ))}
          </span>
          <span className="muted small preview-readout">
            {view ? `${Math.round(scale * 100)}%` : ""}
            {size ? ` · ${size.width}×${size.height}` : ""}
            {hover ? ` · x ${hover.x} y ${hover.y}` : ""}
          </span>
          <span className="spacer" />
          <label className="preview-time-label">
            Time {previewTimeHelp}
            <PreviewTimeInput id={id} time={d.time} />
          </label>
          <button onClick={() => void renderPreview(id, true)} disabled={img?.status === "rendering"}>
            {img?.status === "rendering" ? "Rendering…" : "Render"}
          </button>
          <button className="icon" onClick={closePreview} title="Close (Esc)" aria-label="Close">×</button>
        </div>
        <div
          ref={stageRef}
          className={`preview-stage ${dragging ? "dragging" : ""}`}
          onPointerDown={(e) => {
            if (e.button !== 0 || !view) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            drag.current = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y };
            setDragging(true);
          }}
          onPointerMove={(e) => {
            const p = stagePoint(e);
            if (view && size) setHover(pixelAt(view, size, p.x, p.y));
            const g = drag.current;
            if (!g || !size || !box) return;
            setView((v) => v && clampPan({ zoom: v.zoom, x: g.vx + e.clientX - g.x, y: g.vy + e.clientY - g.y }, size, box));
          }}
          onPointerUp={() => {
            drag.current = undefined;
            setDragging(false);
          }}
          onPointerCancel={() => {
            drag.current = undefined;
            setDragging(false);
          }}
          onPointerLeave={() => setHover(undefined)}
          onDoubleClick={() => (isFit ? preset(1) : fit())}
        >
          {size && view && (
            <img
              src={img!.url}
              alt="Preview frame"
              draggable={false}
              className={`checker ${scale >= 2 ? "pixelated" : ""}`}
              // the checkerboard shows through transparent pixels only; undo the zoom so its squares stay 16 px
              style={{ width: size.width, height: size.height, transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`, backgroundSize: `${16 / view.zoom}px ${16 / view.zoom}px` }}
            />
          )}
          {!size && <div className="preview-empty muted">{img?.status === "rendering" ? "Rendering…" : img?.error ?? "No frame yet."}</div>}
          {size && img?.status === "error" && <div className="preview-error error-text">{img.error}</div>}
          {size && img?.status === "rendering" && <div className="preview-busy">Rendering…</div>}
        </div>
      </div>
    </div>,
    document.body,
  );
}
