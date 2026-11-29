import { describe, expect, it } from "vitest";
import { clampPan, cssZoom, fitView, pixelAt, presetView, screenScale, thumbSize } from "./imageView";

const img = { width: 1920, height: 1080 };
const box = { width: 1000, height: 600 };

describe("imageView", () => {
  it("fits and centres the image", () => {
    const v = fitView(img, box);
    expect(v.zoom).toBeCloseTo((1000 - 32) / 1920);
    expect(v.x).toBeCloseTo(16);
    expect(v.y).toBeCloseTo((600 - 1080 * v.zoom) / 2);
  });

  it("makes 1× one image pixel per device pixel", () => {
    expect(cssZoom(1, 1.5)).toBeCloseTo(1 / 1.5);
    expect(screenScale({ x: 0, y: 0, zoom: 2 / 1.5 }, 1.5)).toBeCloseTo(2);
  });

  it("zooms presets around the middle of the stage", () => {
    const fit = fitView(img, box);
    const one = presetView(fit, 1, img, box, 1);
    expect(one.zoom).toBe(1);
    // the image centre stays in the stage centre
    expect(one.x + 960).toBeCloseTo(500);
    expect(one.y + 540).toBeCloseTo(300);
    // a small image is centred
    const small = presetView(fit, 1, { width: 200, height: 100 }, box, 1);
    expect(small).toEqual({ x: 400, y: 250, zoom: 1 });
  });

  it("keeps part of the image on the stage", () => {
    const v = clampPan({ x: 5000, y: -5000, zoom: 1 }, img, box);
    expect(v.x).toBe(1000 - 32);
    expect(v.y).toBe(32 - 1080);
  });

  it("finds the pixel under the pointer", () => {
    const v = { x: 10, y: 20, zoom: 4 };
    expect(pixelAt(v, img, 10, 20)).toEqual({ x: 0, y: 0 });
    expect(pixelAt(v, img, 17.9, 27.9)).toEqual({ x: 1, y: 1 });
    expect(pixelAt(v, img, 5, 20)).toBeUndefined();
  });

  it("sizes thumbnails with the image's aspect ratio", () => {
    const max = { width: 176, height: 176 };
    expect(thumbSize(img, max)).toEqual({ width: 176, height: 99 });
    expect(thumbSize({ width: 800, height: 800 }, max)).toEqual({ width: 176, height: 176 });
    expect(thumbSize({ width: 1080, height: 1920 }, max)).toEqual({ width: 99, height: 176 });
    expect(thumbSize({ width: 32, height: 16 }, max)).toEqual({ width: 176, height: 88 });
    expect(thumbSize({ width: 1000, height: 10 }, max)).toEqual({ width: 176, height: 8 });
  });
});
