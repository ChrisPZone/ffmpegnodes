// The Inspector's list of a batch's files: shorter names, the filter and each file's state in the
// last batch that ran it. Pure.
import type { BatchItem, BatchState } from "../store/graph";
import { pathKey } from "./prepare";

/** The folder all files share, with its trailing separator; "" when they share none. */
export function commonFolder(files: string[]): string {
  if (!files.length) return "";
  const parts = files.map((f) => f.split(/(?<=[\\/])/));
  // the file names themselves never count
  let n = Math.min(...parts.map((p) => p.length - 1));
  for (let i = 0; i < n; i++) {
    const seg = parts[0][i].replace(/\\/g, "/").toLowerCase();
    if (parts.some((p) => p[i].replace(/\\/g, "/").toLowerCase() !== seg)) {
      n = i;
      break;
    }
  }
  return parts[0].slice(0, n).join("");
}

/** The path below `folder` (from `commonFolder`). */
export const belowFolder = (file: string, folder: string) => file.slice(folder.length);

/** Indices of the files whose name below `folder` contains every word of `query` (any case). */
export function filterFiles(files: string[], folder: string, query: string): number[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return files.flatMap((f, i) => {
    const name = belowFolder(f, folder).toLowerCase();
    return words.every((w) => name.includes(w)) ? [i] : [];
  });
}

/** Each file's item in the newest batch that has it, by `pathKey`. */
export function lastBatchItems(batches: BatchState[]): Map<string, BatchItem> {
  const out = new Map<string, BatchItem>();
  for (const b of [...batches].sort((a, z) => a.startedAt - z.startedAt)) {
    for (const it of b.items) out.set(pathKey(it.path), it);
  }
  return out;
}
