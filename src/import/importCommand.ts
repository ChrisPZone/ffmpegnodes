// Pasted command → graph: tokenize and parse (sync, for the dialog), then probe the inputs and
// read the help of generic filters (IPC injected, like batch/prepare.ts) and build the nodes.
import type { Capabilities, FilterHelp, GNode, Graph, InputNodeData, ProbeResult } from "../model/types";
import { inputDemuxArgs } from "../model/sequence";
import { newInputData } from "../nodes/defs";
import { buildImportGraph, commandFilterNames, type ImportContext, type ImportResult } from "./build";
import { graphFilterNames, mergeIntoGraph, type MergeResult } from "./merge";
import { parseArgs, type ParsedCommand } from "./parseArgs";
import { tokenize } from "./tokenize";

export type { ImportNote, ParsedCommand } from "./parseArgs";

export interface ImportIpc {
  probe: (path: string, inputArgs: string[]) => Promise<ProbeResult>;
  filterHelp: (name: string) => Promise<FilterHelp>;
}

/**
 * The command in an AI answer: the first ``` code block with an ffmpeg line, from that line on, or
 * without code blocks a paragraph that starts with one (its first line and the lines continued with
 * \, ` or ^; an explanation can follow right below). Undefined when the answer has none.
 */
export function findCommand(text: string): string | undefined {
  const t = text.replace(/\r\n/g, "\n");
  const blocks = [...t.matchAll(/```[^\n]*\n([\s\S]*?)```/g)].map((m) => m[1]);
  for (const b of blocks) {
    const lines = b.split("\n");
    const at = lines.findIndex(isCommandStart);
    if (at >= 0) return stripPrompt(lines.slice(at).join("\n"));
  }
  // prose can start with "ffmpeg", a command goes on with an option
  const line = t.split(/\n\s*\n/).find((p) => isCommandStart(p.split("\n")[0]) && /ffmpeg(?:\.exe)?["']?\s+-/i.test(p.split("\n")[0]));
  if (!line) return undefined;
  const lines = line.split("\n");
  const end = lines.findIndex((l) => !/[\\`^]\s*$/.test(l));
  return stripPrompt(lines.slice(0, end < 0 ? undefined : end + 1).join("\n"));
}

/** Like findCommand, but text without code blocks is returned as it is; a leading "$ " or "PS> " prompt is dropped. */
export function extractCommand(text: string): string {
  return (/```/.test(text) ? findCommand(text) : undefined) ?? stripPrompt(text);
}

const isCommandStart = (line: string) => /^\s*(?:\$\s+|PS[^>]*>\s*)?&?\s*["']?(?:\S*[\\/])?ffmpeg(?:\.exe)?["']?(?:\s|$)/i.test(line);
const stripPrompt = (t: string) => t.replace(/^\s*(?:\$|PS[^>\n]*>)\s+/, "");

/** Reads a pasted command; throws with a short message when it isn't one ffmpeg command. */
export function readCommand(text: string): ParsedCommand {
  return parseArgs(tokenize(extractCommand(text)));
}

/** Input options as the demuxer arguments a probe needs (image sequences, EXR layer). */
function demuxArgs(cmd: ParsedCommand, k: number): string[] {
  const d = newInputData(cmd.inputs[k].path);
  for (const o of cmd.inputs[k].opts) {
    const field = ({ framerate: "framerate", start_number: "start_number", start_number_range: "start_number_range", pattern_type: "pattern_type", loop: "loop", layer: "exr_layer" } as const)[o.name as "framerate"];
    if (field && o.value !== undefined) d.options[field] = o.value;
  }
  return inputDemuxArgs(d.options, d.path);
}

export interface ImportOptions {
  caps?: Capabilities;
  /** The editor graph. */
  existing?: Graph;
  newId: (kind: string) => string;
}

/** Probes of the inputs and the help of generic filters. Files the graph already read are not probed again. */
async function readContext(cmd: ParsedCommand, ipc: ImportIpc, opts: Omit<ImportOptions, "newId">, moreFilters: string[] = []): Promise<ImportContext> {
  const probes: (ProbeResult | undefined)[] = [];
  const probeErrors: (string | undefined)[] = [];
  // curated filters fall back to a generic node when they don't fit, so every name may need its help
  const names = [...new Set([...commandFilterNames(cmd), ...moreFilters])];
  const help: Record<string, FilterHelp | undefined> = {};
  await Promise.all([
    ...cmd.inputs.map(async (inp, k) => {
      const args = JSON.stringify(demuxArgs(cmd, k));
      const known = opts.existing?.nodes.find(
        (n): n is GNode<InputNodeData> =>
          n.data.kind === "input" && !!n.data.probe && n.data.path.trim() === inp.path.trim() && (n.data.probedPath ?? n.data.path).trim() === inp.path.trim() && JSON.stringify(inputDemuxArgs(n.data.options, n.data.path)) === args,
      );
      if (known) {
        probes[k] = known.data.probe;
        return;
      }
      try {
        probes[k] = await ipc.probe(inp.path.trim(), demuxArgs(cmd, k));
      } catch (e) {
        probeErrors[k] = String(e);
      }
    }),
    ...names.map(async (n) => {
      // no help: the filter's options are kept as written
      if (opts.caps && !opts.caps.filters.some((f) => f.name === n)) return;
      try {
        help[n] = await ipc.filterHelp(n);
      } catch {
        /* kept as written */
      }
    }),
  ]);
  return { probes, probeErrors, help, caps: opts.caps };
}

export async function importCommand(cmd: ParsedCommand, ipc: ImportIpc, opts: ImportOptions): Promise<ImportResult> {
  return buildImportGraph(cmd, { ...(await readContext(cmd, ipc, opts)), existing: opts.existing }, opts.newId);
}

/** Merges a command into the editor graph instead of adding it (import/merge.ts). */
export async function mergeCommand(cmd: ParsedCommand, ipc: ImportIpc, opts: ImportOptions & { existing: Graph }): Promise<MergeResult> {
  const ctx = await readContext(cmd, ipc, opts, graphFilterNames(opts.existing));
  return mergeIntoGraph(opts.existing, cmd, ctx, opts.newId);
}

/** What a command would do to the graph, for the review list: the graph merged with it, or the nodes to add. */
export type Review = ({ mode: "merge" } & MergeResult) | ({ mode: "add" } & ImportResult);

export async function reviewCommand(mode: Review["mode"], cmd: ParsedCommand, ipc: ImportIpc, opts: ImportOptions & { existing: Graph }): Promise<Review> {
  return mode === "merge" ? { mode, ...(await mergeCommand(cmd, ipc, opts)) } : { mode, ...(await importCommand(cmd, ipc, opts)) };
}
