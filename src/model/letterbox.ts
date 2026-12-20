// Helpers for the "Remove letterbox" node: where its frames come from, the detection
// options from its params, and its diagnostics.
import { parseInputPad } from "../nodes/defs";
import { LETTERBOX_SIDES, letterboxBars } from "../nodes/defs/filters";
import { throughSelector } from "./selectors";
import type { Diagnostic, FilterNodeData, GNode, Graph, InputNodeData, LetterboxOptions, LetterboxResult, LetterboxState, ParamValues, StreamInfo } from "./types";

export const LETTERBOX_ID = "letterbox";

export interface LetterboxSource {
  input: GNode<InputNodeData>;
  stream?: StreamInfo;
  /** Filters between the Input and this node (their geometry may differ from the file's). */
  hops: number;
}

/** Follows the node's video input back to an Input node and its stream. */
export function letterboxSource(g: Graph, nodeId: string): LetterboxSource | undefined {
  let id = nodeId;
  for (let hops = 0; hops < 200; hops++) {
    const e = g.edges.find((x) => x.target === id);
    if (!e) return undefined;
    const via = throughSelector(g, e.source, e.sourceHandle ?? "");
    const src = via?.node;
    if (!src) return undefined;
    if (src.data.kind === "input") {
      const pad = parseInputPad(via.handle);
      const stream = src.data.probe?.streams.find((s) => s.index === pad?.streamIndex);
      return { input: src as GNode<InputNodeData>, stream, hops };
    }
    id = src.id;
  }
  return undefined;
}

/**
 * The Input path to detect bars on by itself, or "" for none: once when first connected to a
 * probed video stream (no values yet), and again when the Input's file changed since the last
 * detection. Waits until the new file is probed.
 */
export function letterboxAutoDetectPath(g: Graph, node: GNode<FilterNodeData>): string {
  const d = node.data;
  if (d.defId !== LETTERBOX_ID || d.letterbox?.running) return "";
  const src = letterboxSource(g, node.id);
  const inp = src?.input.data;
  const path = inp?.path.trim() ?? "";
  if (!inp || !path || !src?.stream?.height || inp.probing) return "";
  // older projects have no probedPath: their probe belongs to the path
  if (inp.probedPath !== undefined && inp.probedPath !== path) return "";
  if (!d.letterbox) return hasBars(d.params) ? "" : path;
  return d.letterbox.path && d.letterbox.path !== path ? path : "";
}

const n = (v: unknown, d: number) => (Number.isFinite(Number(v)) ? Number(v) : d);

/** Any bar set on a side that is on. */
export const hasBars = (p: ParamValues) => Object.values(letterboxBars(p)).some((v) => v > 0);

/** A detection's bars as params: only the sides that are on, the others keep their values. */
export function detectedParams(p: ParamValues, r: LetterboxResult): ParamValues {
  const out: ParamValues = {};
  for (const [side, use] of LETTERBOX_SIDES) if (p[use] !== false) out[side] = r[side];
  return out;
}

/** The node's state after a detection. */
export const detectedState = (path: string, r: LetterboxResult): LetterboxState => ({
  path,
  width: r.width,
  height: r.height,
  usable: r.usable,
  sampled: r.sampled,
  warning: r.warning ?? undefined,
});

export function letterboxOptions(p: ParamValues): LetterboxOptions {
  return {
    samples: Math.max(1, Math.round(n(p.samples, 9))),
    startFrac: n(p.startPct, 10) / 100,
    endFrac: n(p.endPct, 90) / 100,
    blackLevel: Math.max(0, Math.min(255, Math.round(n(p.blackLevel, 10)))),
    rowContentFrac: n(p.rowContentPct, 5) / 100,
    darkFrameMean: n(p.darkMean, 30),
  };
}

const base = (p: string) => p.split(/[\\/]/).pop() ?? p;

/** Problems of one Remove-letterbox node. `inSize` is the negotiated frame size of its input. */
export function letterboxDiagnostics(g: Graph, node: GNode<FilterNodeData>, inSize: { width?: number; height?: number } | undefined): Diagnostic[] {
  const out: Diagnostic[] = [];
  const d = node.data;
  const st = d.letterbox;
  const src = letterboxSource(g, node.id);
  const { top, bottom, left, right } = letterboxBars(d.params);
  const inHeight = inSize?.height;
  const inWidth = inSize?.width;
  if (st?.error) out.push({ severity: "warning", nodeId: node.id, message: `Letterbox detection failed: ${st.error}` });
  else if (!st?.path && !st?.running && !hasBars(d.params)) {
    out.push({ severity: "info", nodeId: node.id, message: src ? "Bars not detected yet: press Detect." : "Connect a video stream from an Input to detect the bars." });
  }
  if (st?.path && src && src.input.data.path.trim() && st.path !== src.input.data.path.trim()) {
    out.push({ severity: "warning", nodeId: node.id, message: `Bars were detected on ${base(st.path)}, but the Input is now ${base(src.input.data.path)}. Detect again.` });
  }
  const sizeDiffers = (st?.height && inHeight && st.height !== inHeight) || (st?.width && inWidth && st.width !== inWidth);
  if (sizeDiffers) {
    const measured = st?.width ? `${st.width}×${st.height}` : `${st?.height}-line`;
    const received = st?.width && inWidth ? `${inWidth}×${inHeight}` : `${inHeight}`;
    out.push({
      severity: "warning",
      nodeId: node.id,
      message: `Bars were measured on ${measured} frames, but this node receives ${received}. Put it directly after the Input, or adjust the values.`,
    });
  }
  if (inHeight && top + bottom >= inHeight) out.push({ severity: "error", nodeId: node.id, message: `Top + bottom (${top + bottom} px) leave no picture of the ${inHeight}-line frame.` });
  if (inWidth && left + right >= inWidth) out.push({ severity: "error", nodeId: node.id, message: `Left + right (${left + right} px) leave no picture of the ${inWidth}-pixel-wide frame.` });
  if (top % 2 || bottom % 2 || left % 2 || right % 2) out.push({ severity: "warning", nodeId: node.id, message: "Odd bar sizes: most encoders need even sizes for 4:2:0 video." });
  return out;
}
