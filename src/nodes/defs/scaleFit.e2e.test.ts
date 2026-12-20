// The Scale nodes' Fit mode through the real ffmpeg: the size it gives must be what fitSize says.
// Opt-in: FFMPEG_E2E=1 pnpm test (+ FFMPEG_E2E_NVENC=1 for scale_cuda, FFMPEG_E2E_VULKAN=1 for scale_vulkan)
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { filterText } from "../../serializer/filtergraph";
import { FILTERS, defaultParams } from "./filters";
import { fitSettings, fitSize } from "./scaleFit";

const ENABLED = !!process.env.FFMPEG_E2E;

const SIZES: [number, number][] = [
  [1920, 1080], [1080, 1920], [640, 360], [1500, 1000], [1000, 1500], [641, 361], [361, 641],
  [1279, 719], [1281, 1281], [3840, 2160], [2560, 1080], [1920, 1200], [1200, 1920], [1366, 768], [1003, 997],
];
const SETTINGS = [
  { long: 1280 },
  { long: 1280, divisible: "1" },
  { long: 1280, divisible: "16" },
  { long: 1280, upscale: true },
  { long: 1920, short: "1080" },
  { long: 1920, short: "1080", upscale: true, divisible: "4" },
  { long: 1001, short: "777", divisible: "8" },
];

/** The frame size ffmpeg gives for a W×H test picture through `chain`. */
function outSize(w: number, h: number, chain: string, pre: string[] = []): string {
  const r = spawnSync("ffmpeg", ["-hide_banner", ...pre, "-f", "lavfi", "-i", `color=s=${w}x${h}:d=0.04`, "-vf", `${chain},showinfo`, "-frames:v", "1", "-f", "null", "-"], { encoding: "utf8" });
  const m = / s:(\d+)x(\d+)/.exec(r.stderr);
  if (!m) throw new Error(`${chain}\n${r.stderr.slice(-1500)}`);
  return `${m[1]}x${m[2]}`;
}

function check(id: string, kind: "box" | "expr", wrap: (t: string) => string, pre: string[] = []) {
  const def = FILTERS.find((d) => d.id === id)!;
  for (const s of SETTINGS) {
    const params = { ...defaultParams(def.params), mode: "fit", ...s };
    const t = filterText(def, params);
    for (const [w, h] of SIZES) {
      const want = fitSize(fitSettings(params), kind, w, h);
      expect(outSize(w, h, wrap(t), pre), `${w}x${h} ${t}`).toBe(`${want.width}x${want.height}`);
    }
  }
}

describe.skipIf(!ENABLED)("Scale Fit through ffmpeg", () => {
  it("scale", () => check("scale", "box", (t) => t), 120_000);
  it.skipIf(!process.env.FFMPEG_E2E_NVENC)("scale_cuda", () => check("scale_cuda", "box", (t) => `format=nv12,hwupload_cuda,${t},hwdownload,format=nv12`), 300_000);
  it.skipIf(!process.env.FFMPEG_E2E_VULKAN)(
    "scale_vulkan",
    () => check("scale_vulkan", "expr", (t) => `format=nv12,hwupload,${t},hwdownload,format=nv12`, ["-init_hw_device", "vulkan=vk", "-filter_hw_device", "vk"]),
    300_000,
  );
});
