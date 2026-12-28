// The value of a size expression ("iw/2", "in_h-280", "trunc(iw/4)*2") when the input size is known.
// Only plain arithmetic: anything else (ffmpeg has many more variables) gives undefined.

const FUNCTIONS: Record<string, (...a: number[]) => number> = { trunc: Math.trunc, floor: Math.floor, ceil: Math.ceil, round: Math.round, min: Math.min, max: Math.max };

export function evalSize(text: unknown, width?: number, height?: number): number | undefined {
  const s = String(text ?? "").trim();
  const tokens = s.match(/\d+(?:\.\d+)?|[a-z_]+|\S/gi) ?? [];
  if (!tokens.length) return undefined;
  const vars: Record<string, number | undefined> = { iw: width, in_w: width, ih: height, in_h: height };
  let i = 0;
  const fail = (): never => {
    throw new Error("not plain arithmetic");
  };
  const take = (t: string) => (tokens[i] === t ? !!++i : false);
  const atom = (): number => {
    const t = tokens[i++];
    if (t === undefined) return fail();
    if (t === "-") return -atom();
    if (t === "(") {
      const v = sum();
      return take(")") ? v : fail();
    }
    if (/^\d/.test(t)) return Number(t);
    if (Object.hasOwn(FUNCTIONS, t) && take("(")) {
      const args = [sum()];
      while (take(",")) args.push(sum());
      return take(")") ? FUNCTIONS[t](...args) : fail();
    }
    return (Object.hasOwn(vars, t) ? vars[t] : undefined) ?? fail();
  };
  const product = (): number => {
    let v = atom();
    for (;;) {
      if (take("*")) v *= atom();
      else if (take("/")) v /= atom();
      else return v;
    }
  };
  const sum = (): number => {
    let v = product();
    for (;;) {
      if (take("+")) v += product();
      else if (take("-")) v -= product();
      else return v;
    }
  };
  try {
    const v = sum();
    return i === tokens.length && Number.isFinite(v) ? Math.trunc(v) : undefined;
  } catch {
    return undefined;
  }
}
