// Jobs write an Output to "<name>.part.<ext>" first and rename it when ffmpeg succeeded, so a file
// under the final name is always complete (and an older one survives a failed run). Pure.
import { isSequencePattern } from "./sequence";
import type { MuxerNodeData } from "./types";

/** "C:/v/movie.mkv" → "C:/v/movie.part.mkv": the extension stays last, so ffmpeg still picks the muxer from it. */
export function partFilePath(path: string): string {
  const m = /^(.*?)(\.[^./\\]*)?$/.exec(path)!;
  return `${m[1]}.part${m[2] ?? ""}`;
}

/** Muxers that write several files, or none. */
const MULTI_FILE_FORMATS = new Set(["segment", "stream_segment", "ssegment", "hls", "dash", "tee", "null", "smoothstreaming", "webm_chunk"]);

/** True when the path names one ordinary file: not a pipe, URL, null device or numbered pattern. */
export function isPlainFilePath(path: string): boolean {
  const p = path.trim();
  if (!p || p === "-" || /^(nul|\/dev\/null)$/i.test(p)) return false;
  // a URL or protocol (pipe:, file:, rtmp://, srt://); one letter is a Windows drive
  if (/^[a-z][a-z0-9+.-]+:/i.test(p)) return false;
  return !isSequencePattern(p);
}

/** True when a job writes this Output to a `.part` file first: on by default, for one ordinary file. */
export function writesPartFile(d: MuxerNodeData, format: string | undefined): boolean {
  if (d.partFile === false) return false;
  if (format && MULTI_FILE_FORMATS.has(format)) return false;
  if (format === "image2" && !d.singleImage) return false;
  return isPlainFilePath(d.path);
}
