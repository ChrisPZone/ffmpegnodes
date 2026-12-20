// After a job's ffmpeg (and HDR10+ steps) ended: rename the `.part` files on success, delete them
// on failure, keep them when stopped, and copy the source file's dates (`keepDates`). IPC injected
// for tests.
import { isPlainFilePath } from "../model/partFile";
import { dateSourcePath } from "../model/outputName";
import type { SerializeResult } from "../serializer";
import type { GNode, Graph, MuxerNodeData } from "../model/types";

export interface OutputFinish {
  path: string;
  /** Written here first; renamed to `path` on success. */
  partPath?: string;
  /** Copy this file's dates to `path`. */
  datesFrom?: string;
}

export interface FinishIpc {
  rename: (part: string, path: string) => Promise<void>;
  remove: (paths: string[]) => Promise<void>;
  copyDates: (from: string, to: string) => Promise<void>;
  exists: (paths: string[]) => Promise<boolean[]>;
}

export type JobResult = "success" | "failed" | "cancelled";

/** What to do with each Output of a job, from the graph the job ran. */
export function outputFinishes(graph: Graph, ser: SerializeResult): OutputFinish[] {
  return ser.outputs.map((o) => {
    const m = graph.nodes.find((n) => n.id === o.nodeId && n.data.kind === "muxer") as GNode<MuxerNodeData> | undefined;
    const datesFrom = m?.data.keepDates && isPlainFilePath(o.path) ? dateSourcePath(graph, m) : undefined;
    return { path: o.path, ...(o.partPath ? { partPath: o.partPath } : {}), ...(datesFrom ? { datesFrom } : {}) };
  });
}

/** Finishes the Outputs; a rename that fails makes the job fail. Returns the job's result. */
export async function finishOutputs(outs: OutputFinish[], result: JobResult, ipc: FinishIpc, log: (line: string) => void): Promise<JobResult> {
  const parts = outs.flatMap((o) => (o.partPath ? [o.partPath] : []));
  if (result === "cancelled") {
    const there = await ipc.exists(parts).catch(() => parts.map(() => false));
    parts.forEach((p, i) => there[i] && log(`■ what was written so far is in ${p}`));
    return result;
  }
  if (result === "failed") {
    if (parts.length) await ipc.remove(parts).catch((e) => log(`⚠ ${String(e)}`));
    return result;
  }
  let ok = true;
  for (const o of outs) {
    if (o.partPath) {
      try {
        await ipc.rename(o.partPath, o.path);
      } catch (e) {
        // the encode itself worked: keep it
        log(`✖ ${String(e)}. The new file stays in ${o.partPath}`);
        ok = false;
        continue;
      }
    }
    if (o.datesFrom) await ipc.copyDates(o.datesFrom, o.path).catch((e) => log(`⚠ Could not copy the file dates: ${String(e)}`));
  }
  return ok ? "success" : "failed";
}
