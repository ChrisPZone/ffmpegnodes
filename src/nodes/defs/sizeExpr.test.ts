import { describe, expect, it } from "vitest";
import { evalSize } from "./sizeExpr";

describe("evalSize", () => {
  it("reads plain arithmetic with the input size", () => {
    const v = (t: unknown) => evalSize(t, 720, 576);
    expect([v("iw/2"), v("in_h-100"), v("trunc((ih-81)/2)*2"), v("min(1280,iw)"), v(640), v("-2"), v("iw")]).toEqual([360, 476, 494, 720, 640, -2, 720]);
  });
  it("gives up on everything else", () => {
    for (const t of ["", "ow/2", "iw*sar", "iw//2", "iw 2", "(iw", "iw/0", "constructor", "min"]) expect(evalSize(t, 720, 576), t).toBeUndefined();
    expect(evalSize("iw/2")).toBeUndefined();
  });
});
