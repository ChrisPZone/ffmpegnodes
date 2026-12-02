// Batch: one graph, many files. `prepareItem` builds the graph for one file of an Input's batch
// list and does the per-file work the editor otherwise does through the Inspector and canvas:
// image sequence scan, EXR layer, ffprobe, letterbox detection. Pure apart from the injected IPC.
import { autoExrLayer, exrLayers, type ExrHeader } from "../model/exr";
import { LETTERBOX_ID, letterboxOptions, letterboxSource } from "../model/letterbox";
import { extOf, frameFile, inputDemuxArgs, isImageFile, isSequencePattern, sequenceFromPattern, splitPath } from "../model/sequence";
import type { Capabilities, Diagnostic, FilterNodeData, GNode, GpuInfo, Graph, InputNodeData, LetterboxOptions, LetterboxResult, ProbeResult } from "../model/types";
import { parseInputPad } from "../nodes/defs";
import { serialize, type SerializeResult } from "../serializer";
import { validate } from "../validation/diagnostics";
import { negotiate } from "../validation/negotiate";

export interface PrepareIpc {
  probe: (path: string, inputArgs: string[]) => Promise<ProbeResult>;
  listDir: (dir: string) => Promise<string[]>;
  exrChannels: (path: string) => Promise<ExrHeader>;
  detectLetterbox: (req: { path: string; inputArgs: string[]; duration: number; width: number; height: number; options: LetterboxOptions }) => Promise<LetterboxResult>;
}

export interface Prepared {
  path: string;
  graph: Graph;
  ser: SerializeResult;
  diagnostics: Diagnostic[];
  /** The first error, when the item can't run. */
  error?: string;
}

/** The Input that has a batch list (the first one), if any. */
export function batchInput(g: Graph): GNode<InputNodeData> | undefined {
  return g.nodes.find((n) => n.data.kind === "input" && (n.data.batch?.items.length ?? 0) > 0) as GNode<InputNodeData> | undefined;
}

/** Replaces a node's data without touching wires (no reconcile: a missing stream becomes a diagnostic, not a dropped wire). */
const withData = (g: Graph, id: string, fn: (d: GNode["data"]) => GNode["data"]): Graph => ({
  ...g,
  nodes: g.nodes.map((n) => (n.id === id ? { ...n, data: fn(n.data) } : n)),
});

/**
 * The graph for `path` on Input `inputId`: sequence, EXR layer, probe and letterbox bars read
 * from that file, then serialized and validated. Rejects only when the file can't be probed.
 */
export async function prepareItem(template: Graph, inputId: string, path: string, ipc: PrepareIpc, ctx: { caps?: Capabilities; gpus?: GpuInfo[] } = {}): Promise<Prepared> {
  const node = template.nodes.find((n) => n.id === inputId);
  if (node?.data.kind !== "input") throw new Error("The batch Input is gone.");
  const drawn = node.data;
  const options = { ...drawn.options };

  // 1. image sequence: its frame range; a start number the user typed (not the drawn sequence's first frame) is kept
  let sequence: InputNodeData["sequence"];
  const { dir, name } = splitPath(path);
  if (isSequencePattern(name) || isImageFile(name)) {
    const entries = await ipc.listDir(dir || ".").catch(() => [] as string[]);
    const seq = isSequencePattern(name) ? sequenceFromPattern(name, entries) : null;
    sequence = seq ?? undefined;
    const typed = options.start_number.trim() && options.start_number.trim() !== String(drawn.sequence?.first ?? "");
    if (seq && !typed) options.start_number = String(seq.first);
  }

  // 2. EXR layer: keep the drawn one when this file has it, else what the editor would pick
  if (extOf(path) === "exr") {
    const first = isSequencePattern(name) ? frameFile(path, Number(options.start_number) || sequence?.first || 0) : path;
    const header = await ipc.exrChannels(first).catch(() => undefined);
    if (header) {
      const layers = exrLayers(header.parts[0]?.channels ?? []);
      const keep = layers.some((l) => l.usable && l.name === options.exr_layer.trim());
      if (!keep) options.exr_layer = autoExrLayer(layers) ?? "";
    }
  }

  // 3. probe
  let probe: ProbeResult | undefined;
  let probeError: string | undefined;
  try {
    probe = await ipc.probe(path, inputDemuxArgs(options, path));
  } catch (e) {
    probeError = String(e);
  }
  let g = withData(template, inputId, (d) => ({ ...(d as InputNodeData), path, options, sequence, probe, probedPath: path, probeError, probing: false }));

  // 4. black bars of every Remove-letterbox node fed by this Input; typed values (never detected) are kept
  if (probe) {
    for (const n of g.nodes) {
      if (n.data.kind !== "filter" || n.data.defId !== LETTERBOX_ID) continue;
      const d = n.data as FilterNodeData;
      const src = letterboxSource(g, n.id);
      if (src?.input.id !== inputId) continue;
      const typed = !d.letterbox?.path && (Number(d.params.top) || Number(d.params.bottom));
      if (typed) continue;
      const width = src.stream?.width ?? 0;
      const height = src.stream?.height ?? 0;
      if (!width || !height) continue;
      const duration = Number(src.stream?.duration ?? probe.format.duration);
      try {
        const r = await ipc.detectLetterbox({ path, inputArgs: inputDemuxArgs(options, path), duration, width, height, options: letterboxOptions(d.params) });
        g = withData(g, n.id, (x) => ({
          ...(x as FilterNodeData),
          params: { ...(x as FilterNodeData).params, top: r.top, bottom: r.bottom },
          letterbox: { path, height: r.height, usable: r.usable, sampled: r.sampled, warning: r.warning ?? undefined },
        }));
      } catch (e) {
        g = withData(g, n.id, (x) => ({ ...(x as FilterNodeData), letterbox: { error: String(e) } }));
      }
    }
  }

  const ser = serialize(g);
  const diagnostics = validate(g, ser, negotiate(g), ctx.caps, ctx.gpus);
  if (probeError) return { path, graph: g, ser, diagnostics, error: probeError };
  // direct wires name a stream number; another file may not have it
  const missing = g.edges
    .filter((e) => e.source === inputId)
    .map((e) => parseInputPad(e.sourceHandle ?? "")?.streamIndex)
    .find((i) => i !== undefined && !probe?.streams.some((s) => s.index === i));
  if (missing !== undefined) return { path, graph: g, ser, diagnostics, error: `This file has no stream #${missing}. Put the Input's streams behind Stream Selectors.` };
  const err = diagnostics.find((x) => x.severity === "error");
  // a letterbox detection that failed is only a warning in the editor; in a batch it would encode with the old bars
  const lbErr = diagnostics.find((x) => x.severity === "warning" && x.message.startsWith("Letterbox detection failed"));
  return { path, graph: g, ser, diagnostics, error: err?.message ?? lbErr?.message ?? (ser.outputs.length ? undefined : "Nothing to write for this file.") };
}

/** Output paths compared the way the file system does on Windows and macOS. */
export const pathKey = (p: string) => p.trim().replace(/\\/g, "/").toLowerCase();
