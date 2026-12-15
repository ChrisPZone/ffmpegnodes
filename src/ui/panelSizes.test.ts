import { describe, expect, it } from "vitest";
import { clampSize, DEFAULT_SIZES, MIN_SIZES, parseSizes } from "./panelSizes";

describe("panel sizes", () => {
  it("clamps between the minimum and the room left", () => {
    expect(clampSize("palette", 50, 800)).toBe(MIN_SIZES.palette);
    expect(clampSize("palette", 900, 800)).toBe(800);
    expect(clampSize("inspector", 400.6, 800)).toBe(401);
    // no room at all: the minimum wins
    expect(clampSize("dock", 300, 20)).toBe(MIN_SIZES.dock);
  });

  it("reads stored sizes, falling back to defaults", () => {
    expect(parseSizes(null)).toEqual(DEFAULT_SIZES);
    expect(parseSizes("not json")).toEqual(DEFAULT_SIZES);
    expect(parseSizes('{"palette":300,"dock":"x","inspector":10}')).toEqual({
      palette: 300,
      inspector: MIN_SIZES.inspector,
      dock: DEFAULT_SIZES.dock,
    });
  });
});
