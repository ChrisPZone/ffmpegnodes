// CPU encoder settings → the closest settings of an NVENC or Vulkan encoder. Pure.
import type { HwApi } from "../model/format";
import type { EncoderSettings, KeyValue, ParamValues } from "../model/types";
import { encoderDefaults } from "../nodes/defs";
import { getEncoderSchema, isParamVisible, withDefaults } from "../nodes/defs/encoders";

type Kind = "h264" | "hevc" | "av1";

const KINDS: Record<string, Kind> = { libx264: "h264", libx265: "hevc", libsvtav1: "av1" };

/** The GPU encoder for a CPU encoder's format, if there is one. */
export function gpuCodec(codec: string, api: HwApi): string | undefined {
  const kind = KINDS[codec];
  return kind && `${kind}_${api === "cuda" ? "nvenc" : "vulkan"}`;
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** Points measured on this mapping's first version: SVT-AV1 CRF → av1_vulkan QP (0–255). */
const AV1_VULKAN_QP: [number, number][] = [[0, 0], [24, 70], [32, 90], [40, 110], [63, 200]];

/**
 * The quality number that comes closest to a CRF. NVENC's CQ uses about the same scale; Vulkan has
 * constant QP only, which spends bits less cleverly, so a slightly higher QP matches. From VMAF and
 * file size on short 1080p clips: a starting point, not an equation.
 */
export function gpuQuality(kind: Kind, crf: number, api: HwApi): number {
  if (api === "cuda") return clamp(Math.round(crf), 1, kind === "av1" ? 63 : 51);
  if (kind !== "av1") return clamp(Math.round(crf) + 2, 0, 51);
  const i = Math.max(1, AV1_VULKAN_QP.findIndex(([c]) => crf <= c));
  const [a, b] = [AV1_VULKAN_QP[i - 1], AV1_VULKAN_QP[i]];
  return Math.round(a[1] + ((crf - a[0]) / (b[0] - a[0])) * (b[1] - a[1]));
}

const X26X_PRESET: Record<string, string> = { ultrafast: "p1", superfast: "p1", veryfast: "p2", faster: "p3", fast: "p4", medium: "p5", slow: "p6", slower: "p7", veryslow: "p7", placebo: "p7" };
const SVT_PRESET = ["p7", "p7", "p7", "p7", "p6", "p6", "p5", "p5", "p4", "p4", "p3", "p2", "p1", "p1"];

/** Extra options every video encoder takes the same way. */
const SHARED_EXTRA = new Set(["g", "keyint_min", "force_key_frames", "color_primaries", "color_trc", "colorspace", "color_range", "chroma_sample_location", "fps_mode", "r", "aspect"]);

/** x264 / x265 raw parameters with a counterpart: [option, or an NVENC param]. */
const COLOUR_KEYS: Record<string, string> = { colorprim: "color_primaries", transfer: "color_trc", colormatrix: "colorspace" };
const HDR_KEYS = /^(master-display|max-cll|hdr10|hdr10-opt|hdr-opt|mastering-display|content-light)$/;

export interface EncoderMapping {
  settings: EncoderSettings;
  notes: string[];
}

/**
 * Settings for `codec` that match `from` best. The pixel format is left on auto: the caller
 * decides how the bit depth is kept, which depends on where the frames are.
 */
export function mapEncoder(from: EncoderSettings, codec: string, api: HwApi): EncoderMapping | { stay: string } {
  const kind = KINDS[from.codec];
  const old = getEncoderSchema(from.codec, "video");
  const p = withDefaults(old, from.params);
  const shown = (name: string) => {
    const def = old.params.find((x) => x.name === name);
    const v = def && isParamVisible(def, p) ? String(p[name] ?? "").trim() : "";
    return v;
  };
  const cuda = api === "cuda";
  const params: ParamValues = { ...encoderDefaults(codec, "video") };
  const extra: KeyValue[] = [];
  const notes: string[] = [];
  const lost: string[] = [];

  // ---- rate control
  if (p.rc === "crf") {
    const crf = Number(p.crf);
    if (crf === 0 && kind !== "av1") return { stay: "CRF 0 is lossless, which the GPU encoder does differently" };
    const q = gpuQuality(kind, Number.isFinite(crf) ? crf : 23, api);
    if (cuda) Object.assign(params, { nv_rc: "cq", cq: q });
    else Object.assign(params, { vk_rc: "cqp", qp: q });
    notes.push(`CRF ${p.crf} → ${cuda ? "CQ" : "QP"} ${q}: similar quality, not the same`);
    if (cuda) params.maxrate = shown("maxrate");
    else if (shown("maxrate")) lost.push(`max rate ${shown("maxrate")}`);
  } else {
    params[cuda ? "nv_rc" : "vk_rc"] = p.rc === "cbr" ? "cbr" : "vbr";
    params.b = String(p.b);
    params.maxrate = shown("maxrate");
    params.bufsize = shown("bufsize");
  }

  // ---- speed
  if (cuda) params.preset = (kind === "av1" ? SVT_PRESET[Number(p.preset)] : X26X_PRESET[String(p.preset)]) ?? "p5";
  else if (String(p.preset) !== String(old.params.find((x) => x.name === "preset")?.default)) lost.push(`preset ${p.preset}`);

  // ---- tune, profile, level
  const tune = String(p.tune ?? "");
  if (tune === "zerolatency") params.tune = "ull";
  else if (tune) lost.push(kind === "av1" ? "tune" : `tune ${tune}`);
  const profile = String(p.profile ?? "auto");
  // HEVC and AV1 profiles follow the bit depth of the frames
  if (kind === "h264" && ["baseline", "main", "high"].includes(profile)) params.profile = !cuda && profile === "baseline" ? "constrained_baseline" : profile;
  if (shown("level")) params.level = shown("level");
  if (Number(p.film_grain) > 0) lost.push("film grain");

  // ---- keyframes, extra options and raw parameters
  const setGop = (v: string) => {
    if ("g" in params) params.g = v;
    else if (!extra.some((x) => x.key === "g")) extra.push({ key: "g", value: v });
  };
  if (shown("g")) setGop(shown("g"));
  const setNumber = (name: string, v: string, max: number, label: string) => {
    const n = Number(v);
    if (cuda && name in params && Number.isFinite(n)) params[name] = name === "bf" ? String(clamp(n, 0, max)) : clamp(n, 0, max);
    else lost.push(`${label}=${v}`);
  };
  for (const kv of from.extra) {
    const key = kv.key.trim().replace(/^-+/, "");
    if (!key) continue;
    if (key === "g") setGop(kv.value);
    else if (key === "bf") setNumber("bf", kv.value, 4, "bf");
    else if (key === "rc-lookahead") setNumber("rc_lookahead", kv.value, 250, key);
    else if (SHARED_EXTRA.has(key)) extra.push({ ...kv, key });
    else lost.push(`-${key} ${kv.value}`.trim());
  }
  let hdr = false;
  for (const part of String(p.params ?? "").split(":").map((x) => x.trim()).filter(Boolean)) {
    const [key, value = "1"] = part.split(/=(.*)/s);
    if (key === "log-level") continue;
    if (key === "keyint" && /^\d+$/.test(value)) setGop(value);
    else if (key === "bframes") setNumber("bf", value, 4, key);
    else if (key === "rc-lookahead") setNumber("rc_lookahead", value, 250, key);
    else if (COLOUR_KEYS[key]) extra.push({ key: COLOUR_KEYS[key], value });
    else if (HDR_KEYS.test(key)) hdr = true;
    else lost.push(part);
  }
  if (lost.length) notes.push(`Not carried over: ${lost.join(", ")}`);
  if (hdr) notes.push("The HDR10 mastering values from the raw parameters are not carried over. They are kept only when the source file has them itself");
  return { settings: { codec, params, extra }, notes };
}
