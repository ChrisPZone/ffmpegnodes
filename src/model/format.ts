// Stream formats as they flow along "frames" edges (used for negotiation display and checks).
import type { StreamInfo } from "./types";

/** GPU memory that frames can live in: CUDA (NVIDIA) or Vulkan. */
export type HwApi = "cuda" | "vulkan";

export interface VideoFormat {
  media: "video";
  width?: number;
  height?: number;
  /** Pixel aspect ratio; unset for square pixels or when unknown. */
  sar?: number;
  /** Software pixel format (for GPU frames: the surface's sw_format). */
  pix_fmt?: string;
  fps?: number;
  /** Frames live in GPU memory (CUDA or Vulkan). */
  hw?: HwApi;
}

export interface AudioFormat {
  media: "audio";
  sample_rate?: number;
  channels?: number;
  layout?: string;
}

export interface OtherFormat {
  media: "subtitle" | "data" | "attachment";
  codec?: string;
}

export type StreamFormat = VideoFormat | AudioFormat | OtherFormat;

export function parseRate(r?: string): number | undefined {
  if (!r) return undefined;
  const [n, d] = r.split("/").map(Number);
  if (!n || !Number.isFinite(n)) return undefined;
  const v = d ? n / d : n;
  return Number.isFinite(v) && v > 0 ? Math.round(v * 1000) / 1000 : undefined;
}

/** A pixel aspect ratio for VideoFormat.sar: unset when square, unknown or invalid. */
export const cleanSar = (v?: number): number | undefined => (v !== undefined && Number.isFinite(v) && v > 0 && v !== 1 ? v : undefined);

/** "64:45", "16/9" or "1.5" as a number. */
export function parseRatio(r?: string): number | undefined {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(?:[:/]\s*(\d+(?:\.\d+)?)\s*)?$/.exec(r ?? "");
  const v = m ? Number(m[1]) / Number(m[2] ?? 1) : NaN;
  return Number.isFinite(v) && v > 0 ? v : undefined;
}

export function formatFromStream(s: StreamInfo): StreamFormat {
  switch (s.codec_type) {
    case "video":
      return {
        media: "video",
        width: s.width,
        height: s.height,
        sar: cleanSar(parseRatio(s.sample_aspect_ratio)),
        pix_fmt: s.pix_fmt,
        fps: parseRate(s.avg_frame_rate) ?? parseRate(s.r_frame_rate),
      };
    case "audio":
      return {
        media: "audio",
        sample_rate: s.sample_rate ? Number(s.sample_rate) : undefined,
        channels: s.channels,
        layout: s.channel_layout,
      };
    default:
      return { media: s.codec_type, codec: s.codec_name };
  }
}

export function describeFormat(f?: StreamFormat): string {
  if (!f) return "";
  if (f.media === "video") {
    const parts: string[] = [];
    if (f.width && f.height) parts.push(`${f.width}×${f.height}`);
    else if (f.width || f.height) parts.push(`${f.width ?? "?"}×${f.height ?? "?"}`);
    if (f.pix_fmt) parts.push(f.pix_fmt);
    if (f.fps) parts.push(`${f.fps}fps`);
    if (f.hw) parts.push(`· GPU (${f.hw})`);
    return parts.join(" ");
  }
  if (f.media === "audio") {
    const parts: string[] = [];
    if (f.sample_rate) parts.push(`${f.sample_rate / 1000} kHz`);
    if (f.layout) parts.push(f.layout);
    else if (f.channels) parts.push(`${f.channels}ch`);
    return parts.join(" ");
  }
  return f.codec ?? "";
}

/** Formats CUDA frames can hold (hwupload_cuda accepts these as they are). */
const CUDA_SW_FORMATS = new Set(["nv12", "yuv420p", "yuv444p", "p010le", "p016le", "yuv444p16le", "bgr0", "rgb0", "0rgb", "0bgr", "bgra", "rgba"]);

/** Pixel format to upload a system-memory frame as: unchanged when CUDA can hold it, else the closest one. */
export function cudaUploadFormat(pix_fmt?: string): string | undefined {
  if (!pix_fmt || CUDA_SW_FORMATS.has(pix_fmt)) return pix_fmt;
  const deep = /p1[0-6](le|be)$|^p01[06]/.test(pix_fmt);
  if (/^(yuv|yuvj|gbr)444/.test(pix_fmt)) return deep ? "yuv444p16le" : "yuv444p";
  return deep ? "p010le" : "nv12";
}

/**
 * Formats hwupload puts into Vulkan frames as they are (checked with FFmpeg 9.1 on NVIDIA).
 * Packed 24-bit RGB, packed 4:2:2, the yuvj formats, pal8 and nv21 are refused or crash.
 */
const VULKAN_SW_FORMATS = new Set([
  "nv12", "yuv420p", "yuv420p10le", "yuv420p12le", "p010le", "p012le", "p016le", "yuv422p", "yuv422p10le", "nv16",
  "yuv444p", "yuv444p10le", "yuv444p16le", "rgba", "bgra", "rgb0", "bgr0", "gray", "gray10le", "gbrp", "gbrp10le", "gbrap",
  "yuva420p", "rgba64le",
]);

/** Pixel format to upload a system-memory frame into Vulkan frames as: unchanged when Vulkan can hold it, else the closest one. */
export function vulkanUploadFormat(pix_fmt?: string): string | undefined {
  if (!pix_fmt || VULKAN_SW_FORMATS.has(pix_fmt)) return pix_fmt;
  const plain = pix_fmt.replace(/^yuvj/, "yuv");
  if (VULKAN_SW_FORMATS.has(plain)) return plain;
  if (/^(rgb|bgr)48/.test(pix_fmt)) return "rgba64le";
  if (/^bgr/.test(pix_fmt)) return "bgra";
  if (/^(rgb|argb|abgr|0rgb|0bgr|x2rgb|x2bgr)/.test(pix_fmt)) return "rgba";
  if (/^(yuyv|uyvy|yvyu)422/.test(pix_fmt)) return "yuv422p";
  const deep = /p1[0-6](le|be)$|^p01[026]/.test(pix_fmt);
  if (/^(yuv|gbr)444/.test(pix_fmt)) return deep ? "yuv444p16le" : "yuv444p";
  return deep ? "p010le" : "nv12";
}

/** Pixel format to upload as for frames going into `api` memory. */
export const uploadFormat = (api: HwApi, pix_fmt?: string) => (api === "cuda" ? cudaUploadFormat(pix_fmt) : vulkanUploadFormat(pix_fmt));

/** Format Vulkan video decoding hands out for a given software pixel format (4:2:0 becomes semi-planar). */
export function vulkanSurfaceFormat(pix_fmt?: string): string | undefined {
  if (!pix_fmt) return undefined;
  if (/^yuv420p$|^yuvj420p$|^nv12$/.test(pix_fmt)) return "nv12";
  if (/^yuv420p10(le|be)$|^p010/.test(pix_fmt)) return "p010le";
  if (/^yuv420p12(le|be)$|^p012/.test(pix_fmt)) return "p012le";
  return pix_fmt;
}

/** Pixel format to upload as in front of an encoder: Vulkan encoders take nv12 or p010le and nothing else. */
export const encoderUploadFormat = (api: HwApi, pix_fmt?: string) => {
  if (api === "cuda") return cudaUploadFormat(pix_fmt);
  return pix_fmt && (/p1[0-6](le|be)$|^p01[026]|48|64|f32/.test(pix_fmt) ? "p010le" : "nv12");
};

/** 1.4222… → "64/45": the fraction with the smallest denominator that is close enough. */
export function ratioText(v: number): string {
  for (let d = 1; d <= 1000; d++) {
    const n = Math.round(v * d);
    if (n > 0 && Math.abs(n / d - v) < v * 1e-6) return d === 1 ? String(n) : `${n}/${d}`;
  }
  return v.toFixed(6);
}

/** Format a hardware decoder of `api` hands out. */
export const surfaceFormat = (api: HwApi, pix_fmt?: string) => (api === "cuda" ? cudaSurfaceFormat(pix_fmt) : vulkanSurfaceFormat(pix_fmt));

/** Surface format NVDEC hands out for a given software pixel format. */
export function cudaSurfaceFormat(pix_fmt?: string): string | undefined {
  if (!pix_fmt) return undefined;
  if (/^yuv420p$|^yuvj420p$|^nv12$/.test(pix_fmt)) return "nv12";
  if (/^yuv420p1[02](le|be)$|^p010/.test(pix_fmt)) return "p010le";
  if (/^yuv444p$|^yuvj444p$/.test(pix_fmt)) return "yuv444p";
  if (/^yuv444p1[02](le|be)$/.test(pix_fmt)) return "yuv444p16le";
  return pix_fmt;
}

export const TEN_BIT_PIX_FMTS = /(10|12)(le|be)$|^p010|^p210|^p410|^x2rgb10|^gbrp1[02]/;
