// Pasted command → graph: tokenize and parse (sync, for the dialog), then probe the inputs and
// read the help of generic filters (IPC injected, like batch/prepare.ts) and build the nodes.
import type { Capabilities, FilterHelp, Graph, ProbeResult } from "../model/types";
import { inputDemuxArgs } from "../model/sequence";
import { newInputData } from "../nodes/defs";
import { buildImportGraph, commandFilterNames, type ImportResult } from "./build";
import { parseArgs, type ParsedCommand } from "./parseArgs";
import { tokenize } from "./tokenize";

export type { ImportNote, ParsedCommand } from "./parseArgs";

export interface ImportIpc {
  probe: (path: string, inputArgs: string[]) => Promise<ProbeResult>;
  filterHelp: (name: string) => Promise<FilterHelp>;
}

/**
 * The command inside a pasted AI answer: the first ``` code block with an ffmpeg line, from that
 * line on. Text without code blocks is returned as it is; a leading "$ " or "PS> " prompt is dropped.
 */
export function extractCommand(text: string): string {
  const blocks = [...text.matchAll(/```[^\n]*\n([\s\S]*?)```/g)].map((m) => m[1]);
  for (const b of blocks) {
    const lines = b.split("\n");
    const at = lines.findIndex(isCommandStart);
    if (at >= 0) return stripPrompt(lines.slice(at).join("\n"));
  }
  return stripPrompt(text);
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

export async function importCommand(cmd: ParsedCommand, ipc: ImportIpc, opts: { caps?: Capabilities; existing?: Graph; newId: (kind: string) => string }): Promise<ImportResult> {
  const probes: (ProbeResult | undefined)[] = [];
  const probeErrors: (string | undefined)[] = [];
  // curated filters fall back to a generic node when they don't fit, so every name may need its help
  const names = commandFilterNames(cmd);
  const help: Record<string, FilterHelp | undefined> = {};
  await Promise.all([
    ...cmd.inputs.map(async (inp, k) => {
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
  return buildImportGraph(cmd, { probes, probeErrors, help, caps: opts.caps, existing: opts.existing }, opts.newId);
}
