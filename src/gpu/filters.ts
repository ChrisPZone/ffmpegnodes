// CPU filter node → the CUDA or Vulkan node that does the same. Pure.
import { TEN_BIT_PIX_FMTS, type HwApi, type VideoFormat } from "../model/format";
import type { FilterNodeData, ParamValues } from "../model/types";
import { newFilterData } from "../nodes/defs";
import { XFADE_VULKAN } from "../nodes/defs/filters";
import { isFit } from "../nodes/defs/scaleFit";

export type FilterMapping = { data: FilterNodeData; note?: string } | { stay: string };

/** 4:2:0 in 8 or 10 bits: what every GPU decoder, filter and encoder here takes. Unknown formats pass. */
export const is420 = (pix?: string) => !pix || /^(yuvj?420p(10le)?|nv12|p010le)$/.test(pix);
export const isTenBit = (pix?: string) => !!pix && TEN_BIT_PIX_FMTS.test(pix);

const make = (defId: string, params: ParamValues): FilterNodeData => {
  const d = newFilterData(defId);
  return { ...d, params: { ...d.params, ...params } };
};
const pick = (p: ParamValues, names: string[]): ParamValues => Object.fromEntries(names.filter((n) => p[n] !== undefined).map((n) => [n, p[n]]));

const SIZE = ["mode", "w", "h", "long", "short", "upscale", "divisible"];
const CUDA_ALGORITHM: Record<string, string> = { "": "bicubic", bicubic: "bicubic", bilinear: "bilinear", lanczos: "lanczos", spline: "lanczos", neighbor: "nearest" };
const VULKAN_ALGORITHM: Record<string, string> = { "": "catmull_rom", bicubic: "catmull_rom", bilinear: "bilinear", lanczos: "lanczos", spline: "spline36", neighbor: "nearest" };
const FORMATS: Record<string, string> = { yuv420p: "nv12", nv12: "nv12", yuv420p10le: "p010le", p010le: "p010le" };

type Mapper = (p: ParamValues, ins: (VideoFormat | undefined)[]) => FilterMapping;

const MAP: Record<string, Partial<Record<HwApi, Mapper>>> = {
  scale: {
    cuda: (p) => scaleStay(p) ?? { data: make("scale_cuda", { ...pick(p, [...SIZE, "reset_sar"]), interp_algo: CUDA_ALGORITHM[String(p.flags ?? "")] ?? "bicubic" }) },
    vulkan: (p) =>
      scaleStay(p) ??
      (isFit(p) && p.reset_sar === true
        ? { stay: "Scale (Vulkan) has no \"Square pixels\"" }
        : { data: make("scale_vulkan", { ...pick(p, SIZE), scaler: VULKAN_ALGORITHM[String(p.flags ?? "")] ?? "catmull_rom" }) }),
  },
  crop: {
    cuda: (p) => cropStay(p) ?? { data: make("crop_cuda", pick(p, ["w", "h", "x", "y"])) },
    vulkan: (p) => cropStay(p) ?? { data: make("crop_vulkan", pick(p, ["w", "h", "x", "y"])) },
  },
  transpose: {
    cuda: (p) => ({ data: make("transpose_cuda", pick(p, ["dir"])) }),
    vulkan: (p) => ({ data: make("transpose_vulkan", pick(p, ["dir"])) }),
  },
  flip: {
    cuda: (p) => ({ data: make("transpose_cuda", { dir: flipDir(p) }) }),
    vulkan: (p) => ({ data: make("transpose_vulkan", { dir: flipDir(p) }) }),
  },
  pad: {
    cuda: (p) => ({ data: make("pad_cuda", padParams(p)) }),
    vulkan: (p) => ({ data: make("pad_vulkan", padParams(p)) }),
  },
  format: {
    cuda: (p) => formatNode("cuda", p),
    vulkan: (p) => formatNode("vulkan", p),
  },
  bwdif: {
    cuda: (p) => ({ data: make("bwdif_cuda", pick(p, ["mode", "parity", "deint"])) }),
    vulkan: (p) => ({ data: make("bwdif_vulkan", pick(p, ["mode", "parity", "deint"])) }),
  },
  overlay: {
    cuda: (p, ins) => overlayStay(ins) ?? (ins.some((f) => isTenBit(f?.pix_fmt)) ? { stay: "Overlay (CUDA) takes 8-bit video only" } : { data: make("overlay_cuda", pick(p, ["x", "y"])) }),
    vulkan: (p, ins) => {
      const [x, y] = [p.x, p.y].map((v) => (/^\d+$/.test(String(v ?? "0").trim()) ? Number(v ?? 0) : undefined));
      return overlayStay(ins) ?? (x === undefined || y === undefined ? { stay: "Overlay (Vulkan) takes plain pixel positions only" } : { data: make("overlay_vulkan", { x, y }) });
    },
  },
  xfade: {
    vulkan: (p, ins) => {
      if (/^slide(right|down)$/.test(String(p.transition))) return { stay: `ffmpeg's Vulkan "${p.transition}" draws the old clip in the wrong place` };
      if (!XFADE_VULKAN.includes(String(p.transition))) return { stay: `Crossfade (Vulkan) has no "${p.transition}"` };
      return sameFormat(ins) ?? { data: make("xfade_vulkan", pick(p, ["transition", "duration", "offset"])) };
    },
  },
  lut3d: {
    vulkan: (p) => (/\.cube$/i.test(String(p.file ?? "").trim()) ? { data: make("lut3d_vulkan", { lut: p.file }) } : { stay: "The Vulkan version reads .cube files only" }),
  },
  thumbnail: { cuda: (p) => ({ data: make("thumbnail_cuda", pick(p, ["n"])) }) },
};

/** Filters with a relative on the GPU that gives a visibly different picture. */
const DIFFERENT: Partial<Record<HwApi, Set<string>>> = { vulkan: new Set(["hqdn3d", "eq", "deband", "colorspace"]) };

const flipDir = (p: ParamValues) => (p.dir === "v" ? "vflip" : p.dir === "both" ? "reversal" : "hflip");

function scaleStay(p: ParamValues): { stay: string } | undefined {
  return p.in_color_matrix || p.in_range ? { stay: "The GPU scaler can't set the input colour matrix or range" } : undefined;
}

/** The size is evaluated by the scaler too, which doesn't know crop's own variables. */
function cropStay(p: ParamValues): { stay: string } | undefined {
  return [p.w, p.h].some((v) => /\b(x|y|n|t|hsub|vsub)\b/.test(String(v ?? ""))) ? { stay: "The crop size uses a variable the GPU scaler doesn't have" } : undefined;
}

/** pad reads a size of 0 as the input's. */
const padParams = (p: ParamValues): ParamValues => ({
  ...pick(p, ["w", "h", "x", "y", "color"]),
  ...(String(p.w).trim() === "0" ? { w: "iw" } : {}),
  ...(String(p.h).trim() === "0" ? { h: "ih" } : {}),
});

function formatNode(api: HwApi, p: ParamValues): FilterMapping {
  const format = FORMATS[String(p.pix_fmts)];
  if (!format) return { stay: `${p.pix_fmts} is made on the CPU` };
  return { data: formatFilter(api, format) };
}

/** A Scale node that only converts the pixel format. */
export const formatFilter = (api: HwApi, format: string) => make(api === "cuda" ? "scale_cuda" : "scale_vulkan", { mode: "size", w: "iw", h: "ih", format });

/** GPU filters with two inputs need the same pixel format on both. */
function sameFormat(ins: (VideoFormat | undefined)[]): { stay: string } | undefined {
  if (ins.some((f) => !f?.pix_fmt)) return { stay: "The pixel format of an input is not known" };
  return ins.some((f) => isTenBit(f?.pix_fmt) !== isTenBit(ins[0]?.pix_fmt)) ? { stay: "The inputs have different bit depths" } : undefined;
}

const overlayStay = (ins: (VideoFormat | undefined)[]) =>
  ins[1]?.pix_fmt && /^(yuva|gbrap|rgba|bgra|argb|abgr|ya\d|pal8)/.test(ins[1].pix_fmt) ? { stay: "The overlay has transparency" } : sameFormat(ins);

/** What becomes of a curated CPU filter on `api`. `ins` are the formats that reach its inputs. */
export function mapFilter(d: FilterNodeData, api: HwApi, ins: (VideoFormat | undefined)[]): FilterMapping {
  const name = api === "cuda" ? "CUDA" : "Vulkan";
  const map = MAP[d.defId]?.[api];
  if (d.defId !== "letterbox" && !map) {
    return { stay: DIFFERENT[api]?.has(d.defId) ? `The closest ${name} filter gives a different picture` : `ffmpeg has no ${name} version of it` };
  }
  const odd = ins.find((f) => !is420(f?.pix_fmt));
  // an overlay with transparency has its own, clearer reason
  if (odd && !(d.defId === "overlay" && is420(ins[0]?.pix_fmt))) return { stay: `It gets ${odd.pix_fmt}; only 4:2:0 video is moved to the GPU` };
  if (d.defId === "letterbox") return { data: { ...d, params: { ...d.params, runOn: api } } };
  const r = map!({ ...newFilterData(d.defId).params, ...d.params }, ins);
  return "stay" in r || ins.every((f) => is420(f?.pix_fmt)) ? r : { stay: "Only 4:2:0 video is moved to the GPU" };
}
