// Typed bridge to the Rust backend. Outside Tauri (plain `pnpm dev` in a browser) a mock
// backend answers instead, so the editor and serializer can be developed without Rust.
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { ask, open, save } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import type { AiProtocol, AiSettings } from "../ai/providers";
import type { ExrHeader } from "../model/exr";
import type { Capabilities, GpuInfo, LetterboxOptions, LetterboxResult, ProbeResult } from "../model/types";
import { mockBackend } from "./mock";

export interface Settings {
  ffmpegPath: string;
  ffprobePath: string;
  /** Canvas zoom per mouse-wheel notch, in percent (default 10). UI only. */
  zoomStep?: number;
  /** Batch: jobs at the same time per lane (default 1). */
  batchParallel?: number;
  /** Batch: spread GPU graphs over every NVIDIA GPU, one lane each (default true). */
  batchGpuLanes?: boolean;
  /** "Ask AI…": the service and model (the token is in the system keychain). */
  ai?: AiSettings;
}

export const isTauri = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

const opt = (s: string) => (s.trim() ? s.trim() : null);

export async function getCapabilities(s: Settings): Promise<Capabilities> {
  if (!isTauri()) return mockBackend.capabilities(s.ffmpegPath);
  return invoke<Capabilities>("get_capabilities", { ffmpegPath: opt(s.ffmpegPath) });
}

/** First line of `ffprobe -version`; rejects when ffprobe cannot be started. */
export async function ffprobeVersion(s: Settings): Promise<string> {
  if (!isTauri()) return mockBackend.ffprobeVersion(s.ffprobePath);
  return invoke<string>("ffprobe_version", { ffprobePath: opt(s.ffprobePath) });
}

/** ffprobe a file; `inputArgs` are demuxer options placed before it (see inputDemuxArgs). */
export async function probeFile(path: string, s: Settings, inputArgs: string[] = []): Promise<ProbeResult> {
  if (!isTauri()) return mockBackend.probe(path, inputArgs);
  return invoke<ProbeResult>("probe_file", { path, inputArgs, ffprobePath: opt(s.ffprobePath) });
}

/** File names in a folder (files only, sorted). */
export async function listDir(path: string): Promise<string[]> {
  if (!isTauri()) return mockBackend.listDir(path);
  return invoke<string[]>("list_dir", { path });
}

/** The files of a batch list: paths and `*` / `?` / `**` patterns, in item order, each once. */
export async function expandBatch(items: string[]): Promise<{ files: string[]; unmatched: string[] }> {
  if (!isTauri()) return mockBackend.expandBatch(items);
  return invoke("expand_batch", { items });
}

/** Whether each path exists. */
export async function pathsExist(paths: string[]): Promise<boolean[]> {
  if (!isTauri()) return paths.map((p) => p.includes("exists"));
  return invoke<boolean[]>("paths_exist", { paths });
}

/** Channel names of each part of an EXR file, read from its header. */
export async function exrChannels(path: string): Promise<ExrHeader> {
  if (!isTauri()) return mockBackend.exrChannels(path);
  return invoke<ExrHeader>("exr_channels", { path });
}

/** NVIDIA GPUs in CUDA order, detected through an nvenc encoder of this ffmpeg build. */
export async function listGpus(encoder: string, s: Settings): Promise<GpuInfo[]> {
  if (!isTauri()) return mockBackend.gpus();
  return invoke<GpuInfo[]>("list_gpus", { ffmpegPath: opt(s.ffmpegPath), encoder });
}

/** GPUs in Vulkan order (can differ from CUDA's), from a verbose Vulkan device init of this ffmpeg build. */
export async function listVulkanGpus(s: Settings): Promise<GpuInfo[]> {
  if (!isTauri()) return mockBackend.vulkanGpus();
  return invoke<GpuInfo[]>("list_vulkan_gpus", { ffmpegPath: opt(s.ffmpegPath) });
}

/** Raw `ffmpeg -h filter=<name>` text (parsed by nodes/defs/generic). */
export async function filterHelp(name: string, s: Settings): Promise<string> {
  if (!isTauri()) return mockBackend.filterHelp(name);
  return invoke<string>("filter_help", { ffmpegPath: opt(s.ffmpegPath), name });
}

/** Black bars at the top/bottom of a video, measured on frames spread over the file. */
export async function detectLetterbox(
  req: { path: string; inputArgs: string[]; duration: number; width: number; height: number; options: LetterboxOptions },
  s: Settings,
): Promise<LetterboxResult> {
  if (!isTauri()) return mockBackend.letterbox(req.width, req.height);
  return invoke<LetterboxResult>("detect_letterbox", { ffmpegPath: opt(s.ffmpegPath), ...req });
}

/**
 * Run a preview command (see serializer/preview.ts) and return the PNG it writes to stdout.
 * A newer call with the same `key` cancels the running one, which then rejects with "cancelled".
 */
export async function renderFrame(key: string, args: string[], s: Settings): Promise<Blob> {
  if (!isTauri()) return mockBackend.frame(key, args);
  const bytes = await invoke<ArrayBuffer>("render_frame", { key, args, ffmpegPath: opt(s.ffmpegPath) });
  return new Blob([bytes], { type: "image/png" });
}

export async function cancelFrame(key: string): Promise<void> {
  if (!isTauri()) return mockBackend.cancelFrame(key);
  await invoke("cancel_frame", { key });
}

export interface JobHandlers {
  onProgress: (values: Record<string, string>) => void;
  onLog: (line: string) => void;
  onDone: (success: boolean, code: number | null) => void;
}

/** Start ffmpeg; resolves once it is running. Handlers fire until onDone. */
export async function runJob(jobId: string, args: string[], s: Settings, h: JobHandlers): Promise<void> {
  if (!isTauri()) return mockBackend.run(jobId, args, h);
  const cleanup = await jobListeners(jobId, h);
  try {
    await invoke("run_job", { jobId, args, ffmpegPath: opt(s.ffmpegPath) });
  } catch (err) {
    cleanup();
    throw err;
  }
}

/** Passes the job:progress / job:log / job:done events of `jobId` to `h` until job:done; returns the cleanup. */
async function jobListeners(jobId: string, h: JobHandlers): Promise<() => void> {
  const unlisten: UnlistenFn[] = [];
  const cleanup = () => unlisten.splice(0).forEach((u) => u());
  unlisten.push(
    await listen<{ jobId: string; values: Record<string, string> }>("job:progress", (e) => {
      if (e.payload.jobId === jobId) h.onProgress(e.payload.values);
    }),
    await listen<{ jobId: string; line: string }>("job:log", (e) => {
      if (e.payload.jobId === jobId) h.onLog(e.payload.line);
    }),
    await listen<{ jobId: string; success: boolean; code: number | null }>("job:done", (e) => {
      if (e.payload.jobId !== jobId) return;
      cleanup();
      h.onDone(e.payload.success, e.payload.code);
    }),
  );
  return cleanup;
}

// ---------------------------------------------------------------- HDR10+ steps (src-tauri/src/hdr10plus)
// Each runs under its own step id in the job table, so cancelJob(stepId) stops it.

export interface Hdr10PlusCropResult {
  crop: { w: number; h: number; x: number; y: number } | null;
  width: number;
  height: number;
  usable: number;
  sampled: number;
  warning?: string | null;
}

export interface Hdr10PlusAnalyseResult {
  frames: number;
  scenes: number;
  width: number;
  height: number;
}

export interface Hdr10PlusInjectResult {
  frames: number;
  metadata: number;
  warning?: string | null;
}

/** Calls `onProgress(done, total)` for the "step:progress" events of `stepId` while `run` lasts. */
async function withStepProgress<T>(stepId: string, onProgress: (done: number, total?: number) => void, run: () => Promise<T>): Promise<T> {
  const un = await listen<{ jobId: string; done: number; total?: number | null }>("step:progress", (e) => {
    if (e.payload.jobId === stepId) onProgress(e.payload.done, e.payload.total ?? undefined);
  });
  try {
    return await run();
  } finally {
    un();
  }
}

/** Black bars from one frame per command (see cropCommands). */
export async function hdr10plusCrop(stepId: string, commands: string[][], blackLevel: number, s: Settings, onProgress: (done: number, total?: number) => void): Promise<Hdr10PlusCropResult> {
  if (!isTauri()) return mockBackend.hdr10plusCrop(stepId, commands, onProgress);
  return withStepProgress(stepId, onProgress, () => invoke<Hdr10PlusCropResult>("hdr10plus_crop", { jobId: stepId, ffmpegPath: opt(s.ffmpegPath), commands, blackLevel }));
}

/** Measures every frame of the analysis command and writes the HDR10+ JSON to `jsonOut`. */
export async function hdr10plusAnalyse(
  stepId: string,
  req: { args: string[]; total?: number; options: Record<string, unknown>; jsonOut: string },
  s: Settings,
  onProgress: (done: number, total?: number) => void,
): Promise<Hdr10PlusAnalyseResult> {
  if (!isTauri()) return mockBackend.hdr10plusAnalyse(stepId, req.total, onProgress);
  return withStepProgress(stepId, onProgress, () => invoke<Hdr10PlusAnalyseResult>("hdr10plus_analyse", { jobId: stepId, ffmpegPath: opt(s.ffmpegPath), ...req }));
}

/**
 * Runs the job's encode with an HDR10+ analysis as its last Output (`encodeMeasureCommand`), so the
 * frames are decoded once. The encode reports through `h` under `jobId` like `runJob` (its
 * `-progress` must go to stderr: stdout carries the y4m) and stops with `cancelJob(jobId)`; the
 * analysis reports to `stepId`. Resolves when both are done; rejects with "cancelled" after a stop,
 * with "the encode failed …" when ffmpeg failed, else with the analysis error (ffmpeg is stopped).
 */
export async function hdr10plusEncode(
  jobId: string,
  stepId: string,
  req: { args: string[]; total?: number; options: Record<string, unknown>; jsonOut: string },
  s: Settings,
  h: JobHandlers,
  onProgress: (done: number, total?: number) => void,
): Promise<Hdr10PlusAnalyseResult> {
  if (!isTauri()) return mockBackend.hdr10plusEncode(jobId, req.args, req.total, h, onProgress);
  const unlisten = await jobListeners(jobId, h);
  try {
    return await withStepProgress(stepId, onProgress, () => invoke<Hdr10PlusAnalyseResult>("hdr10plus_encode", { jobId, stepId, ffmpegPath: opt(s.ffmpegPath), ...req }));
  } catch (err) {
    // ffmpeg did not start: no job:done will come
    if (/^Could not start/.test(String(err))) unlisten();
    throw err;
  }
}

/** Writes `output` = the video-only MP4 `input` with the metadata of `jsonPath` in every frame. */
export async function hdr10plusInject(stepId: string, req: { input: string; output: string; jsonPath: string; maxLeadIn: number }, onProgress: (done: number, total?: number) => void): Promise<Hdr10PlusInjectResult> {
  if (!isTauri()) return mockBackend.hdr10plusInject(stepId, onProgress);
  return withStepProgress(stepId, onProgress, () => invoke<Hdr10PlusInjectResult>("hdr10plus_inject", { jobId: stepId, ...req }));
}

/** Deletes temporary files of an HDR10+ job (Rust refuses names without ".hdr10plus-tmp"). */
/** Renames a finished job's `.part` file to its final name (replacing an existing file). */
export async function finishPartFile(part: string, path: string): Promise<void> {
  if (!isTauri()) return;
  await invoke("finish_part_file", { part, path });
}

/** Deletes `.part` files (only those); missing ones are fine. */
export async function removePartFiles(paths: string[]): Promise<void> {
  if (!isTauri()) return;
  await invoke("remove_part_files", { paths });
}

/** Gives `to` the modified (and on Windows / macOS created) date of `from`. */
export async function copyFileDates(from: string, to: string): Promise<void> {
  if (!isTauri()) return;
  await invoke("copy_file_dates", { from, to });
}

export async function removeTempFiles(paths: string[]): Promise<void> {
  if (!isTauri()) return;
  await invoke("remove_temp_files", { paths });
}

export async function cancelJob(jobId: string): Promise<void> {
  if (!isTauri()) return mockBackend.cancel(jobId);
  await invoke("cancel_job", { jobId });
}

// ---------------------------------------------------------------- Ask AI (src-tauri/src/ai.rs)
// Rust adds the token of the server the request goes to; it can't be read back from here.

export async function aiHasToken(url: string): Promise<boolean> {
  if (!isTauri()) return mockBackend.aiHasToken(url);
  return invoke<boolean>("ai_has_token", { url });
}

/** Stores the token for the server of `url`; an empty one removes it. False: only kept until the app closes. */
export async function aiSetToken(url: string, token: string): Promise<boolean> {
  if (!isTauri()) return mockBackend.aiSetToken(url, token);
  return invoke<boolean>("ai_set_token", { url, token });
}

/** POST with a body, else GET. Rejects with "cancelled" after aiCancel(id). `token`: typed but not saved yet. */
export async function aiRequest(id: string, url: string, protocol: AiProtocol, body?: string, token?: string): Promise<{ status: number; body: string }> {
  if (!isTauri()) return mockBackend.aiRequest(id, url, protocol, body);
  return invoke("ai_request", { id, url, protocol, body: body ?? null, token: token?.trim() || null });
}

export async function aiCancel(id: string): Promise<void> {
  if (!isTauri()) return mockBackend.aiCancel(id);
  await invoke("ai_cancel", { id });
}

/**
 * Calls `allowClose` when the user closes the app window; the window stays open when it
 * resolves false. Outside Tauri the browser's own "leave page?" prompt is used.
 */
export async function guardWindowClose(allowClose: () => Promise<boolean>, busy: () => boolean): Promise<void> {
  if (!isTauri()) {
    window.addEventListener("beforeunload", (e) => {
      if (busy()) e.preventDefault();
    });
    return;
  }
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  await getCurrentWindow().onCloseRequested(async (e) => {
    if (!(await allowClose())) e.preventDefault();
  });
}

type DialogFilter = { name: string; extensions: string[] };

export const MEDIA_FILTERS: DialogFilter[] = [
  { name: "Media", extensions: ["mkv", "mp4", "mov", "webm", "avi", "ts", "m2ts", "mxf", "mp3", "m4a", "aac", "flac", "wav", "ogg", "opus", "srt", "ass", "vtt", "png", "jpg", "jpeg", "tif", "tiff", "dpx", "exr", "bmp", "webp", "tga"] },
  { name: "All files", extensions: ["*"] },
];

/** Save dialog of an Output: video files or a numbered image sequence. */
export const OUTPUT_FILTERS: DialogFilter[] = [
  { name: "Video / audio", extensions: ["mp4", "mkv", "mov", "webm", "ts", "mxf", "mp3", "m4a", "flac", "wav", "opus", "gif"] },
  { name: "Image sequence", extensions: ["png", "tif", "tiff", "dpx", "exr", "jpg"] },
  { name: "All files", extensions: ["*"] },
];

export const PROJECT_FILTERS: DialogFilter[] = [{ name: "ffmpegnodes graph", extensions: ["json"] }];

export async function pickOpenFile(filters: DialogFilter[] = MEDIA_FILTERS): Promise<string | null> {
  if (!isTauri()) return window.prompt("Path to file (browser mode: probing is mocked)", "C:/videos/in.mkv");
  const r = await open({ multiple: false, directory: false, filters });
  return typeof r === "string" ? r : null;
}

/** Several files at once (batch lists). */
export async function pickOpenFiles(filters: DialogFilter[] = MEDIA_FILTERS): Promise<string[]> {
  if (!isTauri()) {
    const r = window.prompt("Paths, separated by ; (browser mode)", "C:/videos/a.mkv;C:/videos/b.mkv");
    return r ? r.split(";").map((x) => x.trim()).filter(Boolean) : [];
  }
  const r = await open({ multiple: true, directory: false, filters });
  return Array.isArray(r) ? r : typeof r === "string" ? [r] : [];
}

/**
 * Yes/no question that really waits for the answer. Inside Tauri, window.confirm does not
 * block (it returns before the user answers), so the native dialog is used there.
 */
export async function confirmDialog(message: string, opts: { title?: string; okLabel?: string; cancelLabel?: string } = {}): Promise<boolean> {
  if (!isTauri()) return window.confirm(message);
  return ask(message, { title: opts.title ?? "ffmpegnodes", kind: "warning", okLabel: opts.okLabel ?? "OK", cancelLabel: opts.cancelLabel ?? "Cancel" });
}

/** Query string of windows opened with "New window"; they keep their own autosave. */
export const NEW_WINDOW_QUERY = "window=new";

/** Opens another app window with a fresh graph (a browser tab outside Tauri). */
export async function openNewWindow(): Promise<void> {
  if (!isTauri()) {
    window.open(`${location.pathname}?${NEW_WINDOW_QUERY}`, "_blank");
    return;
  }
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  // labels must match the "win-*" pattern in src-tauri/capabilities/default.json
  const label = `win-${crypto.randomUUID().slice(0, 8)}`;
  const w = new WebviewWindow(label, { url: `index.html?${NEW_WINDOW_QUERY}`, title: "ffmpegnodes", width: 1440, height: 900, minWidth: 900, minHeight: 600, dragDropEnabled: false });
  await new Promise<void>((resolve, reject) => {
    void w.once("tauri://created", () => resolve());
    void w.once("tauri://error", (e) => reject(new Error(String(e.payload))));
  });
}

/** Opens a web page (https only) in the system browser. */
export async function openExternal(url: string): Promise<void> {
  if (!/^https:\/\//.test(url)) return;
  if (!isTauri()) {
    window.open(url, "_blank", "noopener");
    return;
  }
  await openUrl(url);
}

export async function pickFolder(defaultPath?: string): Promise<string | null> {
  if (!isTauri()) return window.prompt("Folder", defaultPath || "C:/videos/");
  const r = await open({ multiple: false, directory: true, defaultPath: defaultPath || undefined });
  return typeof r === "string" ? r : null;
}

export async function pickSaveFile(defaultPath?: string, filters?: DialogFilter[]): Promise<string | null> {
  if (!isTauri()) return window.prompt("Save to path", defaultPath ?? "C:/videos/out.mp4");
  return (await save({ defaultPath, filters })) ?? null;
}

export async function readTextFile(path: string): Promise<string> {
  if (!isTauri()) return mockBackend.read(path);
  return invoke<string>("read_text_file", { path });
}

export async function writeTextFile(path: string, contents: string): Promise<void> {
  if (!isTauri()) return mockBackend.write(path, contents);
  await invoke("write_text_file", { path, contents });
}
