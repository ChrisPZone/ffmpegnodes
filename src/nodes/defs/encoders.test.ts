import { describe, expect, it } from "vitest";
import type { ParamValues } from "../../model/types";
import { changedEncoderParams, ENCODERS, getEncoderSchema, withDefaults, type EncoderParamDef } from "./encoders";

/** A value different from the param's default. */
function otherValue(p: EncoderParamDef): string | number | boolean {
  if (p.type === "bool") return p.default !== true;
  if (p.type === "int" || p.type === "float") return Number(p.default) + 1 > (p.max ?? Infinity) ? Number(p.default) - 1 : Number(p.default) + 1;
  if (p.options?.length) return p.options.find((o) => o.value !== String(p.default))!.value;
  return "x";
}

describe("summaryParams", () => {
  // states to test from: the defaults, and the defaults with each enum param set to each option
  const bases = (params: EncoderParamDef[]): ParamValues[] => {
    const defaults = Object.fromEntries(params.map((p) => [p.name, p.default]));
    return [defaults, ...params.flatMap((p) => (p.type === "enum" ? (p.options ?? []).map((o) => ({ ...defaults, [p.name]: o.value })) : []))];
  };
  for (const s of ENCODERS.filter((e) => e.summary)) {
    it(`${s.codec}: lists every param the summary reads`, () => {
      const listed = new Set(s.summaryParams ?? []);
      for (const base of bases(s.params)) {
        for (const p of s.params.filter((x) => !listed.has(x.name))) {
          expect(s.summary!({ ...base, [p.name]: otherValue(p) }), `${p.name} from ${JSON.stringify(base)}`).toBe(s.summary!(base));
        }
      }
    });
  }
});

describe("changedEncoderParams", () => {
  const x264 = getEncoderSchema("libx264", "video");
  const names = (params: ParamValues) => changedEncoderParams(x264, params).map((p) => p.name);

  it("lists nothing at the defaults", () => {
    expect(names(withDefaults(x264, {}))).toEqual([]);
  });

  it("lists changed settings, not the ones in the summary", () => {
    expect(names({ crf: 18, preset: "slow", tune: "film", params: "aq-mode=3" })).toEqual(["preset", "tune", "params"]);
  });

  it("skips hidden settings", () => {
    // max rate only applies to ABR
    expect(names({ rc: "crf", maxrate: "8M" })).toEqual([]);
    expect(names({ rc: "abr", maxrate: "8M" })).toEqual(["maxrate"]);
  });

  it("treats numbers and their strings as equal", () => {
    const flac = getEncoderSchema("flac", "audio");
    expect(changedEncoderParams(flac, { compression_level: "5" })).toEqual([]);
  });

  it("lists the nvenc GPU, which the summary doesn't show", () => {
    const nv = getEncoderSchema("hevc_nvenc", "video");
    expect(changedEncoderParams(nv, { preset: "p7", gpu: "1" }).map((p) => p.name)).toEqual(["gpu"]);
  });
});
