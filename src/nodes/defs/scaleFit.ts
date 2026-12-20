// Scale nodes' "Fit" mode: the longest edge at most L (and the shortest at most S), landscape or
// portrait, keeping the aspect ratio and (unless upscaling is on) never enlarging. Pure: the
// params, the filter text for scale / scale_cuda / scale_vulkan and the size ffmpeg will give.
import type { ParamValues } from "../../model/types";
import { escapeFilterGraph, escapeOptionValue } from "../../serializer/escape";
import type { FilterParamDef } from "./filters";

export const FIT_MODE = "fit";

export const isFit = (p: ParamValues) => p.mode === FIT_MODE;
const notFit = (p: ParamValues) => !isFit(p);

/** The mode switch, first in the Inspector. */
export const SCALE_MODE_PARAM: FilterParamDef = {
  name: "mode",
  label: "Mode",
  type: "enum",
  default: "size",
  ui: true,
  options: [
    { value: "size", label: "Width × height" },
    { value: FIT_MODE, label: "Fit (longest edge)" },
  ],
  description: "Fit: limit the longest edge, for landscape and portrait videos alike, keeping the aspect ratio.",
};

/** Width / height params only show in the "size" mode. */
export const sizeOnly = (p: FilterParamDef): FilterParamDef => ({ ...p, visibleIf: notFit });

export const FIT_PARAMS: FilterParamDef[] = [
  { name: "long", label: "Longest edge (px)", type: "int", default: 1920, min: 16, max: 16384, ui: true, face: true, visibleIf: isFit, description: "The longer side (width for landscape, height for portrait) is at most this." },
  {
    name: "short",
    label: "Shortest edge (px)",
    type: "string",
    default: "",
    placeholder: "no limit",
    ui: true,
    face: true,
    visibleIf: isFit,
    description: "Optional limit for the shorter side. 1920 / 1080 fits 1080p either way round.",
  },
  { name: "upscale", label: "Upscale", type: "bool", default: false, ui: true, face: true, visibleIf: isFit, description: "Also enlarge videos that are smaller than the limit." },
  {
    name: "divisible",
    label: "Divisible by",
    type: "enum",
    default: "2",
    ui: true,
    visibleIf: isFit,
    options: [{ value: "1", label: "1 (any size)" }, { value: "2", label: "2 (4:2:0 video)" }, { value: "4" }, { value: "8" }, { value: "16" }],
    description: "Width and height are rounded down to a multiple of this. Most encoders need 2.",
  },
];

/** Square pixels for anamorphic sources (scale and scale_cuda only). */
export const RESET_SAR_PARAM: FilterParamDef = {
  name: "reset_sar",
  label: "Square pixels",
  type: "bool",
  default: false,
  visibleIf: isFit,
  description: "Scale anamorphic video to square pixels first, so the longest edge is the displayed one.",
};

export interface FitSettings {
  long: number;
  short: number;
  upscale: boolean;
  divisible: number;
}

export function fitSettings(p: ParamValues): FitSettings {
  const long = Math.max(16, Math.round(Number(p.long)) || 1920);
  const s = Math.round(Number(String(p.short ?? "").trim() || NaN));
  const short = Number.isFinite(s) && s > 0 ? Math.min(s, long) : long;
  const n = Number(p.divisible);
  return { long, short, upscale: p.upscale === true, divisible: [1, 2, 4, 8, 16].includes(n) ? n : 2 };
}

/**
 * The `w=…:h=…` options, escaped for both filtergraph levels. "box" (scale, scale_cuda): a box of at
 * most the source size, filled with force_original_aspect_ratio=decrease. "expr" (scale_vulkan,
 * which has no such option): the side that binds is set, the other is -n.
 */
export function fitOptions(s: FitSettings, kind: "box" | "expr"): string {
  const { long: L, short: S, upscale, divisible: n } = s;
  const esc = (v: string) => escapeFilterGraph(escapeOptionValue(v));
  const land = "gte(iw,ih)";
  if (kind === "box") {
    const lw = S === L ? `${L}` : `if(${land},${L},${S})`;
    const lh = S === L ? `${L}` : `if(${land},${S},${L})`;
    const w = upscale ? lw : `min(${lw},iw)`;
    const h = upscale ? lh : `min(${lh},ih)`;
    return `w=${esc(w)}:h=${esc(h)}:force_original_aspect_ratio=decrease${n > 1 ? `:force_divisible_by=${n}` : ""}`;
  }
  const edge = (lim: string, dim: string) => {
    const v = upscale ? lim : `min(${lim},${dim})`;
    return n > 1 ? `trunc(${v}/${n})*${n}` : v;
  };
  const bw = S === L ? land : `if(${land},gte(iw*${S},ih*${L}),lt(ih*${S},iw*${L}))`;
  const lw = S === L ? `${L}` : `if(${land},${L},${S})`;
  const lh = S === L ? `${L}` : `if(${land},${S},${L})`;
  const w = `if(${bw},${edge(lw, "iw")},-${n})`;
  const h = `if(${bw},-${n},${edge(lh, "ih")})`;
  return `w=${esc(w)}:h=${esc(h)}`;
}

/** ffmpeg's av_rescale(a, b, c): a·b/c rounded to the nearest, halves away from zero. */
const rescale = (a: number, b: number, c: number) => Math.floor((a * b + Math.floor(c / 2)) / c);

/**
 * The output size ffmpeg gives for a W×H input (square pixels), following
 * ff_scale_eval_dimensions / ff_scale_adjust_dimensions.
 */
export function fitSize(s: FitSettings, kind: "box" | "expr", W: number, H: number): { width: number; height: number } {
  const { long: L, upscale, divisible: n } = s;
  const S = Math.min(s.short, L);
  const land = W >= H;
  const lw = land ? L : S;
  const lh = land ? S : L;
  if (kind === "box") {
    let w = upscale ? lw : Math.min(W, lw);
    let h = upscale ? lh : Math.min(H, lh);
    const tw = rescale(h, W, H * n) * n;
    const th = rescale(w, H, W * n) * n;
    w = Math.min(tw, w);
    h = Math.min(th, h);
    if (n > 1) {
      w = Math.floor(w / n) * n;
      h = Math.floor(h / n) * n;
    }
    return { width: w, height: h };
  }
  const bw = land ? W * S >= H * L : H * S < W * L;
  const edge = (lim: number, dim: number) => Math.floor((upscale ? lim : Math.min(lim, dim)) / n) * n;
  if (bw) {
    const w = edge(lw, W);
    return { width: w, height: rescale(w, H, W * n) * n };
  }
  const h = edge(lh, H);
  return { width: rescale(h, W, H * n) * n, height: h };
}
