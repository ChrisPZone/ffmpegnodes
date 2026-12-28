// Checks the command in an AI answer against the editor graph: reads it, merges it, and lists what
// is wrong with it. File access is injected like in import/importCommand.ts.
import type { Capabilities, Diagnostic, GpuInfo, Graph } from "../model/types";
import { findCommand, readCommand, reviewCommand, type ImportIpc, type Review } from "../import/importCommand";
import type { ParsedCommand } from "../import/parseArgs";
import { serialize } from "../serializer";
import { validate } from "../validation/diagnostics";
import { negotiate } from "../validation/negotiate";
import type { Checked } from "./ask";

export interface CheckOptions {
  caps?: Capabilities;
  gpus?: GpuInfo[];
  newId: (kind: string) => string;
}

export const canMerge = (g: Graph) => g.nodes.some((n) => n.data.kind === "muxer");

/** The errors the Problems tab would show. */
export function graphErrors(g: Graph, opts: Pick<CheckOptions, "caps" | "gpus">): Diagnostic[] {
  return validate(g, serialize(g), negotiate(g), opts.caps, opts.gpus).filter((d) => d.severity === "error");
}

/** Error messages of `after` that `before` doesn't have (each as often as it is new). */
function newErrors(before: Diagnostic[], after: Diagnostic[]): string[] {
  const known = before.map((d) => d.message);
  return after.flatMap(({ message }) => {
    const k = known.indexOf(message);
    if (k < 0) return [message];
    known.splice(k, 1);
    return [];
  });
}

/** An answer without a command (a question back, an explanation) has neither result nor problems. */
export async function checkAnswer(text: string, graph: Graph, ipc: ImportIpc, opts: CheckOptions): Promise<Checked<Review>> {
  const found = findCommand(text);
  if (found === undefined) return { problems: [] };
  let cmd: ParsedCommand;
  try {
    cmd = readCommand(found);
  } catch (e) {
    return { problems: [(e as Error).message] };
  }
  const result = await reviewCommand(canMerge(graph) ? "merge" : "add", cmd, ipc, { caps: opts.caps, existing: graph, newId: opts.newId });
  // nothing to apply, so no result
  if (result.mode === "merge" && result.blocked) return { problems: [result.blocked] };
  const after = result.mode === "merge" ? result.graph : { nodes: [...graph.nodes, ...result.graph.nodes], edges: [...graph.edges, ...result.graph.edges] };
  const unread = result.notes.filter((n) => n.level === "error").map((n) => n.text);
  return { result, problems: [...new Set([...unread, ...newErrors(graphErrors(graph, opts), graphErrors(after, opts))])] };
}
