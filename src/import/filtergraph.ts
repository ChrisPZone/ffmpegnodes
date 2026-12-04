// Filtergraph text → filters and links, the inverse of serializer/filtergraph.ts. Follows
// ffmpeg's own parser (libavfilter/graphparser.c): two levels of unescaping (the filtergraph,
// then each filter's option list), labels, "," chains and ";" separated chains.

export interface FgArg {
  /** Absent for a positional (shorthand) value. */
  key?: string;
  value: string;
}

export interface FgFilter {
  name: string;
  /** The "@name" instance suffix, if any. */
  instance?: string;
  args: FgArg[];
  /** The option list after the filtergraph level was unescaped ("" when there is none). */
  argText: string;
  /** Labels in front of the filter, in order. */
  inLabels: string[];
  /** Labels after the filter: they name its first output pads. */
  outLabels: string[];
  /** The filter before it in its chain (","): its next unlabeled output feeds this filter's next input. */
  chainedFrom?: number;
}

export interface Filtergraph {
  filters: FgFilter[];
}

export class FiltergraphError extends Error {}

/**
 * ffmpeg's av_get_token: reads up to an unquoted, unescaped character of `term`. `\` escapes
 * the next character, '…' is literal. Leading whitespace is skipped, trailing whitespace dropped.
 */
export function getToken(s: string, pos: number, term: string): { token: string; pos: number } {
  let i = pos;
  while (i < s.length && /\s/.test(s[i])) i++;
  let out = "";
  let keep = 0; // length of out that must not be trimmed (escaped / quoted)
  while (i < s.length && !term.includes(s[i])) {
    const c = s[i];
    if (c === "\\" && i + 1 < s.length) {
      out += s[i + 1];
      i += 2;
      keep = out.length;
    } else if (c === "'") {
      i++;
      while (i < s.length && s[i] !== "'") out += s[i++];
      if (i < s.length) i++;
      keep = out.length;
    } else {
      out += c;
      i++;
    }
  }
  let end = out.length;
  while (end > keep && /\s/.test(out[end - 1])) end--;
  return { token: out.slice(0, end), pos: i };
}

const KEY_CHAR = /[A-Za-z0-9_\-./]/;

/** A filter's option list ("320:-2:flags=lanczos") → positional and named values. */
export function parseFilterArgs(text: string): FgArg[] {
  const args: FgArg[] = [];
  let i = 0;
  if (!text.trim()) return args;
  for (;;) {
    // "key=" when the text starts with key characters followed by "="
    let j = i;
    while (j < text.length && /\s/.test(text[j])) j++;
    let k = j;
    while (k < text.length && KEY_CHAR.test(text[k])) k++;
    if (k > j && text[k] === "=") {
      const v = getToken(text, k + 1, ":");
      args.push({ key: text.slice(j, k), value: v.token });
      i = v.pos;
    } else {
      const v = getToken(text, i, ":");
      args.push({ value: v.token });
      i = v.pos;
    }
    if (i >= text.length) break;
    i++; // the ":"
  }
  return args;
}

function skipSpace(s: string, i: number) {
  while (i < s.length && /\s/.test(s[i])) i++;
  return i;
}

function readLabels(s: string, pos: number): { labels: string[]; pos: number } {
  const labels: string[] = [];
  let i = skipSpace(s, pos);
  while (s[i] === "[") {
    const end = s.indexOf("]", i + 1);
    if (end < 0) throw new FiltergraphError(`A label is not closed: ${s.slice(i, i + 20)}`);
    const name = s.slice(i + 1, end).trim();
    if (!name) throw new FiltergraphError("Empty label []");
    labels.push(name);
    i = skipSpace(s, end + 1);
  }
  return { labels, pos: i };
}

/** Parses a -filter_complex / -vf / -af value. */
export function parseFiltergraph(text: string): Filtergraph {
  const filters: FgFilter[] = [];
  const s = text;
  let i = skipSpace(s, 0);
  // "sws_flags=…;" in front of the graph: scale options for the whole graph
  if (/^sws_flags=/.test(s.slice(i))) {
    throw new FiltergraphError("sws_flags in front of a filtergraph is not supported; put flags= on the scale filters.");
  }
  let prev: number | undefined;
  while (i < s.length) {
    const ins = readLabels(s, i);
    i = ins.pos;
    // name, up to "=" or a terminator
    let j = i;
    while (j < s.length && !"=,;[".includes(s[j]) && !/\s/.test(s[j])) j++;
    const fullName = s.slice(i, j);
    if (!fullName) throw new FiltergraphError(`Expected a filter name at "${s.slice(i, i + 20)}"`);
    i = skipSpace(s, j);
    let argText = "";
    if (s[i] === "=") {
      const t = getToken(s, i + 1, "[],;");
      argText = t.token;
      i = t.pos;
    }
    const [name, instance] = fullName.split("@", 2);
    const outs = readLabels(s, i);
    i = outs.pos;
    const f: FgFilter = { name, args: parseFilterArgs(argText), argText, inLabels: ins.labels, outLabels: outs.labels };
    if (instance) f.instance = instance;
    if (prev !== undefined) f.chainedFrom = prev;
    filters.push(f);
    const idx = filters.length - 1;
    i = skipSpace(s, i);
    if (i >= s.length) break;
    if (s[i] === ",") prev = idx;
    else if (s[i] === ";") prev = undefined;
    else throw new FiltergraphError(`Unexpected "${s[i]}" after ${fullName}`);
    i = skipSpace(s, i + 1);
  }
  return { filters };
}
