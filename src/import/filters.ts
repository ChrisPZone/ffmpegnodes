// One parsed filter → filter node data. A curated node is used only when it gives back the same
// filter text; otherwise a generic node holds the filter, with its options when the help text
// is known, else verbatim in its "Extra options".
import type { Capabilities, FilterHelp, FilterNodeData, ParamValues } from "../model/types";
import { FILTERS, type FilterDef, type FilterParamDef } from "../nodes/defs/filters";
import { GENERIC_ID, RAW_PARAM, genericDef } from "../nodes/defs/generic";
import { FIT_MODE } from "../nodes/defs/scaleFit";
import { escapeFilterGraph, escapeOptionValue } from "../serializer/escape";
import { filterText } from "../serializer/filtergraph";
import { parseFiltergraph, type FgArg, type FgFilter } from "./filtergraph";

/** Two option values ffmpeg reads the same way ("0.5" and ".5"). */
export function sameValue(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.trim() === "" || b.trim() === "") return false;
  const x = Number(a);
  const y = Number(b);
  return Number.isFinite(x) && Number.isFinite(y) && x === y;
}

/** Args by option name: positional values take the names in `positional`; undefined when there are too many. */
function byName(args: FgArg[], positional: string[], alias: Record<string, string> = {}): Map<string, string> | undefined {
  const m = new Map<string, string>();
  let k = 0;
  for (const a of args) {
    if (a.key === undefined) {
      const name = positional[k++];
      if (!name) return undefined;
      m.set(name, a.value);
    } else m.set(alias[a.key] ?? a.key, a.value);
  }
  return m;
}

function sameArgs(a: Map<string, string> | undefined, b: Map<string, string> | undefined, defaults?: Map<string, string>): boolean {
  if (!a || !b) return false;
  for (const k of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(k) ?? defaults?.get(k);
    const y = b.get(k) ?? defaults?.get(k);
    if (x === undefined || y === undefined || !sameValue(x, y)) return false;
  }
  return true;
}

/** The single filter a text renders to, or undefined. */
function reparse(text: string): FgFilter | undefined {
  try {
    const g = parseFiltergraph(text);
    const f = g.filters[0];
    return g.filters.length === 1 && !f.inLabels.length && !f.outLabels.length ? f : undefined;
  } catch {
    return undefined;
  }
}

/** A command-line value as a param value, or undefined when it doesn't fit the param's type. */
export function coerce(p: Pick<FilterParamDef, "type" | "options">, v: string): ParamValues[string] | undefined {
  switch (p.type) {
    case "int":
    case "float": {
      const n = Number(v);
      return v.trim() !== "" && Number.isFinite(n) ? n : undefined;
    }
    case "bool":
      return /^(1|true)$/i.test(v) ? true : /^(0|false)$/i.test(v) ? false : undefined;
    case "enum":
      return p.options?.some((o) => o.value === v) ? v : undefined;
    default:
      return v;
  }
}

/** Every combination of a def's UI-only choice params, the defaults first. */
function uiCombos(def: FilterDef): ParamValues[] {
  let combos: ParamValues[] = [{}];
  for (const p of def.params) {
    if (!p.ui || p.type !== "enum" || !p.options?.length) continue;
    const values = [p.default, ...p.options.map((o) => o.value).filter((v) => v !== p.default)];
    combos = combos.flatMap((c) => values.map((v) => ({ ...c, [p.name]: v })));
    if (combos.length > 64) return combos.slice(0, 64);
  }
  return combos;
}

function assignCurated(def: FilterDef, combo: ParamValues, args: FgArg[]): ParamValues | undefined {
  const params: ParamValues = {};
  for (const p of def.params) {
    if (p.ui) params[p.name] = combo[p.name] ?? p.default;
    // options the command leaves out stay out of the filter text
    else params[p.name] = p.type === "string" || p.type === "file" ? "" : p.default;
  }
  const positional = def.params.filter((p) => p.positional && !p.ui);
  let k = 0;
  for (const a of args) {
    const p = a.key === undefined ? positional[k++] : def.params.find((x) => x.name === a.key && !x.ui);
    if (!p) return undefined;
    const v = coerce(p, a.value);
    if (v === undefined) return undefined;
    params[p.name] = v;
  }
  return params;
}

const FIT_OPTIONS = new Set(["w", "h", "force_original_aspect_ratio", "force_divisible_by"]);

/** The Scale nodes write w / h; ffmpeg also takes width / height. */
const SIZE_ALIAS: Record<string, string> = { width: "w", height: "h" };

/**
 * A Scale node in Fit mode that renders exactly this filter: the limits are tried from the
 * numbers in its w / h expressions.
 */
function fitFilter(def: FilterDef, f: FgFilter, positional: string[], want: Map<string, string> | undefined): FilterNodeData | undefined {
  if (!want || !def.params.some((p) => p.name === "mode")) return undefined;
  const w = want.get("w");
  const h = want.get("h");
  if (!w || !h || !(/\b(iw|ih)\b/.test(w + h) || want.has("force_original_aspect_ratio"))) return undefined;
  const nums = [...new Set([...`${w} ${h}`.matchAll(/\d+/g)].map((m) => Number(m[0])))].filter((n) => n >= 16);
  if (!nums.length || nums.length > 4) return undefined;
  const rest = f.args.filter((a, k) => (a.key === undefined ? k >= 2 : !FIT_OPTIONS.has(a.key)));
  const base = assignCurated(def, {}, rest);
  if (!base) return undefined;
  // w / h are not written in Fit mode: keep their defaults for a switch back to Width × height
  for (const p of def.params) if (p.name === "w" || p.name === "h") base[p.name] = p.default;
  const long = Math.max(...nums);
  for (const short of ["", ...nums.filter((n) => n < long).map(String)])
    for (const divisible of ["2", "1", "4", "8", "16"])
      for (const upscale of [false, true]) {
        const params: ParamValues = { ...base, mode: FIT_MODE, long, short, upscale, divisible };
        const got = reparse(filterText(def, params));
        if (got && got.name === f.name && sameArgs(want, byName(got.args, positional))) return { kind: "filter", defId: def.id, params };
      }
  return undefined;
}

/** A curated node that renders exactly this filter, if there is one. */
export function curatedFilter(filter: FgFilter): FilterNodeData | undefined {
  for (const def of FILTERS) {
    const f = def.params.some((p) => p.name === "long") ? { ...filter, args: filter.args.map((a) => (a.key && SIZE_ALIAS[a.key] ? { ...a, key: SIZE_ALIAS[a.key] } : a)) } : filter;
    if (def.id === "letterbox" || (def.ffName !== f.name && !def.build)) continue;
    const positional = def.params.filter((p) => p.positional && !p.ui).map((p) => p.name);
    const want = byName(f.args, positional);
    if (def.ffName === f.name) {
      const fit = fitFilter(def, f, positional, want);
      if (fit) return fit;
    }
    for (const combo of uiCombos(def)) {
      const params = assignCurated(def, combo, f.args);
      if (!params) continue;
      let text: string;
      try {
        text = filterText(def, params);
      } catch {
        continue;
      }
      const got = reparse(text);
      if (got && got.name === f.name && sameArgs(want, byName(got.args, positional))) return { kind: "filter", defId: def.id, params };
    }
  }
  return undefined;
}

export interface GenericContext {
  caps?: Capabilities;
  help?: FilterHelp;
  /** Pads the command gives the filter (labels and chain links), at least 1. */
  inputs: number;
  outputs: number;
  /** Media of what feeds it, for filters this ffmpeg doesn't list. */
  media: "video" | "audio";
}

/** A generic node for the filter; its options are set where they fit, the rest are "Extra options". */
export function genericFilter(f: FgFilter, ctx: GenericContext): { data: FilterNodeData; known: boolean } {
  const listed = ctx.caps?.filters.find((x) => x.name === f.name);
  const io = listed?.io ?? (ctx.media === "audio" ? "A->A" : "V->V");
  const spec = { name: f.name, io, description: listed?.description ?? "", ...(ctx.help ? { help: ctx.help } : {}) };
  const def = genericDef(spec);
  const base: ParamValues = {};
  const names = new Set(def.params.map((p) => p.name));
  if (names.has("_nin")) base._nin = Math.max(1, ctx.inputs);
  if (names.has("_nout")) base._nout = Math.max(1, ctx.outputs);
  if (names.has("_min")) base._min = ctx.media;
  if (names.has("_mout")) base._mout = ctx.media;
  const allRaw = (): FilterNodeData => ({ kind: "filter", defId: GENERIC_ID, params: { ...base, ...(f.argText ? { [RAW_PARAM]: escapeFilterGraph(f.argText) } : {}) }, generic: spec });

  const help = ctx.help;
  if (!help) return { data: allRaw(), known: !!listed };
  const positional = help.options.map((o) => o.name);
  const alias: Record<string, string> = {};
  for (const o of help.options) for (const a of o.aliases) alias[a] = o.name;
  const params: ParamValues = { ...base };
  const raw: string[] = [];
  let k = 0;
  for (const a of f.args) {
    const name = a.key === undefined ? positional[k++] : (alias[a.key] ?? a.key);
    if (!name) return { data: allRaw(), known: true };
    const p = def.params.find((x) => x.name === name && !x.ui);
    const v = p && coerce(p, a.value);
    if (p && v !== undefined) params[name] = v;
    else raw.push(`${name}=${escapeOptionValue(a.value)}`);
  }
  if (raw.length) params[RAW_PARAM] = escapeFilterGraph(raw.join(":"));
  const data: FilterNodeData = { kind: "filter", defId: GENERIC_ID, params, generic: spec };
  // options left at ffmpeg's default are not written, which is the same filter
  const defaults = new Map(def.params.filter((p) => !p.ui).map((p) => [p.name, typeof p.default === "boolean" ? (p.default ? "1" : "0") : String(p.default)]));
  const got = reparse(filterText(def, params));
  const ok = got && got.name === f.name && sameArgs(byName(f.args, positional, alias), byName(got.args, positional, alias), defaults);
  return { data: ok ? data : allRaw(), known: true };
}
