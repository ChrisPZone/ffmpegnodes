import { describe, expect, it } from "vitest";
import { type VideoFormat, formatFromStream } from "../../model/format";
import { filterText } from "../../serializer/filtergraph";
import { FILTERS, defaultParams } from "./filters";
import { fitSettings, fitSize } from "./scaleFit";

const def = (id: string) => FILTERS.find((d) => d.id === id)!;
const params = (id: string, p: Record<string, string | number | boolean>) => ({ ...defaultParams(def(id).params), ...p });
const text = (id: string, p: Record<string, string | number | boolean>) => filterText(def(id), params(id, p));
const fit = (long: number, extra: Record<string, string | number | boolean> = {}) => ({ mode: "fit", long, ...extra });

describe("Scale Fit mode", () => {
  it("keeps the width × height mode as it was", () => {
    expect(text("scale", {})).toBe("scale=1920:-2");
    expect(text("scale_cuda", {})).toBe("scale_cuda=1920:-2");
    expect(text("scale_vulkan", {})).toBe("libplacebo=w=1920:h=-2:upscaler=catmull_rom:downscaler=catmull_rom:disable_linear=1:apply_dolbyvision=0");
  });

  it("writes a box no larger than the source for scale and scale_cuda", () => {
    expect(text("scale", fit(1280))).toBe("scale=w=min(1280\\,iw):h=min(1280\\,ih):force_original_aspect_ratio=decrease:force_divisible_by=2");
    expect(text("scale_cuda", fit(1280, { divisible: "1", upscale: true, interp_algo: "lanczos" }))).toBe("scale_cuda=w=1280:h=1280:force_original_aspect_ratio=decrease:interp_algo=lanczos");
    expect(text("scale", fit(1920, { short: "1080", reset_sar: true, flags: "lanczos" }))).toBe(
      "scale=w=min(if(gte(iw*sar\\,ih)\\,1920\\,1080)\\,round(iw*sar)):h=min(if(gte(iw*sar\\,ih)\\,1080\\,1920)\\,ih):force_original_aspect_ratio=decrease:force_divisible_by=2:reset_sar=1:flags=lanczos",
    );
  });

  it("writes the same box calculation out for scale_vulkan", () => {
    expect(text("scale_vulkan", fit(1280))).toBe(
      "libplacebo=w=min(round(min(1280\\,ih)*iw/ih/2)\\,trunc(min(1280\\,iw)/2))*2:h=min(round(min(1280\\,iw)*ih/iw/2)\\,trunc(min(1280\\,ih)/2))*2:upscaler=catmull_rom:downscaler=catmull_rom:disable_linear=1:apply_dolbyvision=0",
    );
    expect(text("scale_vulkan", fit(1280, { divisible: "1", upscale: true }))).toBe("libplacebo=w=min(round(1280*iw/ih)\\,1280):h=min(round(1280*ih/iw)\\,1280):upscaler=catmull_rom:downscaler=catmull_rom:disable_linear=1:apply_dolbyvision=0");
  });

  it("ignores a short limit that is empty, zero or larger than the long one", () => {
    expect(fitSettings({ long: 1280, short: "" }).short).toBe(1280);
    expect(fitSettings({ long: 1280, short: "0" }).short).toBe(1280);
    expect(fitSettings({ long: 1280, short: "4000" }).short).toBe(1280);
    expect(fitSettings({ long: 1280, short: "720" }).short).toBe(720);
  });

  // sizes measured with ffmpeg (see the e2e test)
  const s = fitSettings({ long: 1280, divisible: "2" });
  const cases: [number, number, number, number][] = [
    [1920, 1080, 1280, 720],
    [1080, 1920, 720, 1280],
    [640, 360, 640, 360],
    [1500, 1000, 1280, 854],
    [1000, 1500, 854, 1280],
    [641, 361, 640, 360],
    [1279, 719, 1278, 718],
    [3840, 2160, 1280, 720],
  ];
  it.each(cases)("%i×%i → %i×%i", (w, h, ow, oh) => expect(fitSize(s, w, h)).toEqual({ width: ow, height: oh }));

  it("never exceeds the limits, and the source only when upscaling", () => {
    const sizes = [[1920, 1080], [1080, 1920], [1920, 1079], [1280, 720], [640, 360], [641, 361], [1366, 768], [2560, 1080], [1003, 997]];
    for (const [w, h] of sizes)
      for (const long of [1920, 1280, 1001])
        for (const short of ["", "1080", "777"])
          for (const divisible of ["1", "2", "4", "8", "16"])
            for (const upscale of [false, true]) {
              const f = fitSettings({ long, short, divisible, upscale });
              const o = fitSize(f, w, h);
              const at = `${w}x${h} ${JSON.stringify(f)} → ${o.width}x${o.height}`;
              expect(Math.max(o.width, o.height), at).toBeLessThanOrEqual(f.long);
              expect(Math.min(o.width, o.height), at).toBeLessThanOrEqual(f.short);
              if (!upscale) expect(o.width <= w && o.height <= h, at).toBe(true);
              expect([o.width % f.divisible, o.height % f.divisible], at).toEqual([0, 0]);
            }
  });

  it("fits the displayed size with square pixels", () => {
    const sq = (p: Record<string, string | number | boolean>) => fitSettings({ long: 1920, ...p, reset_sar: true });
    expect(fitSize(sq({}), 720, 576, 64 / 45)).toEqual({ width: 1024, height: 576 });
    expect(fitSize(sq({}), 720, 480, 8 / 9)).toEqual({ width: 640, height: 480 });
    expect(fitSize(sq({ long: 800 }), 720, 576, 64 / 45)).toEqual({ width: 800, height: 450 });
    // off: the stored size counts
    expect(fitSize(fitSettings({ long: 1920 }), 720, 576, 64 / 45)).toEqual({ width: 720, height: 576 });
  });

  it("limits the short edge too", () => {
    const b = fitSettings({ long: 1920, short: "1080" });
    expect(fitSize(b, 1920, 1200)).toEqual({ width: 1728, height: 1080 });
    expect(fitSize(b, 1200, 1920)).toEqual({ width: 1080, height: 1728 });
    expect(fitSize(b, 1920, 1200)).toEqual({ width: 1728, height: 1080 });
    expect(fitSize(b, 2560, 1080)).toEqual({ width: 1920, height: 810 });
  });

  it("upscales only when asked", () => {
    expect(fitSize(fitSettings({ long: 1280, upscale: true }), 640, 360)).toEqual({ width: 1280, height: 720 });
    expect(fitSize(fitSettings({ long: 1280, upscale: true }), 360, 640)).toEqual({ width: 720, height: 1280 });
  });

  it("negotiates the fitted size", () => {
    for (const id of ["scale", "scale_cuda", "scale_vulkan"]) {
      const [out] = def(id).transform!([{ media: "video", width: 1080, height: 1920 }], params(id, fit(1280)));
      expect(out, id).toMatchObject({ width: 720, height: 1280 });
    }
  });

  it("follows the pixel aspect of the stream", () => {
    const pal = formatFromStream({ index: 0, codec_type: "video", width: 720, height: 576, sample_aspect_ratio: "64:45" }) as VideoFormat;
    const run = (id: string, p: Record<string, string | number | boolean>, f = pal) => def(id).transform!([f], params(id, p))[0] as VideoFormat;
    expect(run("scale_vulkan", { w: "1024", h: "576" }).sar ?? 1).toBeCloseTo(1, 9);
    for (const id of ["scale", "scale_cuda"]) {
      expect(run(id, fit(1920, { reset_sar: true })), id).toMatchObject({ width: 1024, height: 576 });
      expect(run(id, fit(1920, { reset_sar: true })).sar, id).toBeUndefined();
      // stretched to the display size without reset_sar: ffmpeg makes the pixels square
      expect(run(id, { w: "1024", h: "576" }).sar ?? 1, id).toBeCloseTo(1, 9);
    }
    expect(run("transpose", {}).sar).toBeCloseTo(45 / 64, 9);
    expect(run("setsar", { r: "1" }).sar).toBeUndefined();
    expect(run("setsar", { mode: "dar", r: "4/3" }).sar).toBeCloseTo(16 / 15, 9);
    expect((formatFromStream({ index: 0, codec_type: "video", sample_aspect_ratio: "0:1" }) as VideoFormat).sar).toBeUndefined();
  });
});
