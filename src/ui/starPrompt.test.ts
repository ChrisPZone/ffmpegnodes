import { describe, expect, it } from "vitest";
import { finishedOn, shouldAskForStar, STAR_AFTER } from "./starPrompt";

describe("finishedOn", () => {
  it("counts only jobs on the same version", () => {
    const stored = JSON.stringify({ version: "0.15.0", count: 7 });
    expect(finishedOn(stored, "0.15.0")).toBe(7);
    expect(finishedOn(stored, "0.16.0")).toBe(0);
  });
  it("reads nothing or junk as 0", () => {
    expect(finishedOn(null, "0.15.0")).toBe(0);
    expect(finishedOn("5", "0.15.0")).toBe(0);
    expect(finishedOn("{", "0.15.0")).toBe(0);
  });
});

describe("shouldAskForStar", () => {
  it("asks once enough jobs have finished on this version", () => {
    expect(shouldAskForStar(STAR_AFTER - 1, null, "0.15.0")).toBe(false);
    expect(shouldAskForStar(STAR_AFTER, null, "0.15.0")).toBe(true);
  });
  it("never asks again after Star", () => {
    expect(shouldAskForStar(STAR_AFTER, "starred", "0.16.0")).toBe(false);
  });
  it("asks again on the next version after ×", () => {
    expect(shouldAskForStar(STAR_AFTER, "0.15.0", "0.15.0")).toBe(false);
    expect(shouldAskForStar(STAR_AFTER, "0.15.0", "0.16.0")).toBe(true);
  });
});
