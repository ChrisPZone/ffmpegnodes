import { describe, expect, it } from "vitest";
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
    expect(text("scale_vulkan", {})).toBe("scale_vulkan=w=1920:h=-2");
  });

  it("writes a box no larger than the source for scale and scale_cuda", () => {
    expect(text("scale", fit(1280))).toBe("scale=w=min(1280\\,iw):h=min(1280\\,ih):force_original_aspect_ratio=decrease:force_divisible_by=2");
    expect(text("scale_cuda", fit(1280, { divisible: "1", upscale: true, interp_algo: "lanczos" }))).toBe("scale_cuda=w=1280:h=1280:force_original_aspect_ratio=decrease:interp_algo=lanczos");
    expect(text("scale", fit(1920, { short: "1080", reset_sar: true, flags: "lanczos" }))).toBe(
      "scale=w=min(if(gte(iw\\,ih)\\,1920\\,1080)\\,iw):h=min(if(gte(iw\\,ih)\\,1080\\,1920)\\,ih):force_original_aspect_ratio=decrease:force_divisible_by=2:reset_sar=1:flags=lanczos",
    );
  });

  it("writes the binding side for scale_vulkan", () => {
    expect(text("scale_vulkan", fit(1280))).toBe("scale_vulkan=w=if(gte(iw\\,ih)\\,trunc(min(1280\\,iw)/2)*2\\,-2):h=if(gte(iw\\,ih)\\,-2\\,trunc(min(1280\\,ih)/2)*2)");
    expect(text("scale_vulkan", fit(1280, { divisible: "1", upscale: true }))).toBe("scale_vulkan=w=if(gte(iw\\,ih)\\,1280\\,-1):h=if(gte(iw\\,ih)\\,-1\\,1280)");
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
  it.each(cases)("box: %i×%i → %i×%i", (w, h, ow, oh) => expect(fitSize(s, "box", w, h)).toEqual({ width: ow, height: oh }));
  it.each(cases.filter(([w]) => w !== 1279))("expr: %i×%i → %i×%i", (w, h, ow, oh) => expect(fitSize(s, "expr", w, h)).toEqual({ width: ow, height: oh }));

  it("limits the short edge too", () => {
    const b = fitSettings({ long: 1920, short: "1080" });
    expect(fitSize(b, "box", 1920, 1200)).toEqual({ width: 1728, height: 1080 });
    expect(fitSize(b, "box", 1200, 1920)).toEqual({ width: 1080, height: 1728 });
    expect(fitSize(b, "expr", 1920, 1200)).toEqual({ width: 1728, height: 1080 });
    expect(fitSize(b, "box", 2560, 1080)).toEqual({ width: 1920, height: 810 });
  });

  it("upscales only when asked", () => {
    expect(fitSize(fitSettings({ long: 1280, upscale: true }), "box", 640, 360)).toEqual({ width: 1280, height: 720 });
    expect(fitSize(fitSettings({ long: 1280, upscale: true }), "expr", 360, 640)).toEqual({ width: 720, height: 1280 });
  });

  it("negotiates the fitted size", () => {
    for (const id of ["scale", "scale_cuda", "scale_vulkan"]) {
      const [out] = def(id).transform!([{ media: "video", width: 1080, height: 1920 }], params(id, fit(1280)));
      expect(out, id).toMatchObject({ width: 720, height: 1280 });
    }
  });
});
