import { describe, expect, it } from "vitest";
import { autoExrLayer, exrLayers } from "./exr";
import { frameFile } from "./sequence";

describe("exrLayers", () => {
  it("groups channels by their prefix and checks what ffmpeg can decode", () => {
    const layers = exrLayers(["A", "B", "G", "R", "diffuse.B", "diffuse.G", "diffuse.R", "N.X", "N.Y", "N.Z", "depth.Z", "spec.r", "spec.g", "spec.b", "light.key.R", "light.key.G", "light.key.B", "mask.Y"]);
    expect(layers.map((l) => [l.name, l.channels.join(" "), l.usable])).toEqual([
      ["", "A B G R", true],
      ["depth", "Z", false],
      ["diffuse", "B G R", true],
      ["light.key", "R G B", true],
      ["mask", "Y", true],
      ["N", "X Y Z", true],
      ["spec", "r g b", true],
    ]);
  });

  it("has no default layer when every channel has a prefix", () => {
    expect(exrLayers(["beauty.R", "beauty.G", "beauty.B"]).map((l) => l.name)).toEqual(["beauty"]);
  });
});

describe("autoExrLayer", () => {
  it("picks the first readable layer when the default can't be read", () => {
    // Blender multi-part: part 0 holds Output.R/G/B/A only
    expect(autoExrLayer(exrLayers(["Output.A", "Output.B", "Output.G", "Output.R"]))).toBe("Output");
    expect(autoExrLayer(exrLayers(["depth.Z", "spec.R", "spec.G", "spec.B"]))).toBe("spec");
    expect(autoExrLayer(exrLayers(["R", "G", "B", "diffuse.R", "diffuse.G", "diffuse.B"]))).toBeUndefined();
    expect(autoExrLayer(exrLayers(["depth.Z"]))).toBeUndefined();
  });
});

describe("frameFile", () => {
  it("puts the frame number into the pattern", () => {
    expect(frameFile("C:/r/shot_%04d.exr", 1001)).toBe("C:/r/shot_1001.exr");
    expect(frameFile("/r/f%d.exr", 7)).toBe("/r/f7.exr");
    expect(frameFile("/r/100%%_%03d.exr", 5)).toBe("/r/100%_005.exr");
  });
});
