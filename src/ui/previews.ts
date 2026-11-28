// Preview node images: renders, auto-refresh and cleanup. The images live here, not in node
// data, so they are never saved into projects or autosave. Each window has its own state.
import { create } from "zustand";
import * as ipc from "../ipc/ffmpeg";
import type { GNode, Graph, PreviewNodeData } from "../model/types";
import { previewCommand } from "../serializer/preview";
import { useGraph } from "../store/graph";

export interface PreviewImage {
  status: "idle" | "rendering" | "ok" | "error";
  /** Object URL of the last good frame (kept while re-rendering or after an error). */
  url?: string;
  width?: number;
  height?: number;
  error?: string;
  /** The command the image (or error) belongs to. */
  args?: string[];
  /** Command + ffmpeg path of the last render, to skip unchanged ones. */
  key?: string;
  /** Time the image was grabbed at. */
  time?: string;
}

export const usePreviews = create<{ byId: Record<string, PreviewImage>; /** Preview shown in the viewer dialog. */ openId?: string }>(() => ({ byId: {} }));

export const openPreview = (id: string) => usePreviews.setState({ openId: id });
export const closePreview = () => usePreviews.setState({ openId: undefined });

export const AUTO_DELAY_MS = 500;

/** Rust keys preview processes by this; it must be unique across windows. */
const WINDOW_KEY = crypto.randomUUID().slice(0, 8);
const procKey = (id: string) => `${WINDOW_KEY}:${id}`;

const generation = new Map<string, number>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();

const patch = (id: string, p: Partial<PreviewImage>) =>
  usePreviews.setState((s) => ({ byId: { ...s.byId, [id]: { ...(s.byId[id] ?? { status: "idle" }), ...p } } }));

const graphNow = (): Graph => {
  const { nodes, edges } = useGraph.getState();
  return { nodes: nodes as GNode[], edges };
};

function imageSize(blob: Blob): Promise<{ width: number; height: number }> {
  if (typeof createImageBitmap === "function") {
    return createImageBitmap(blob).then((b) => {
      const r = { width: b.width, height: b.height };
      b.close();
      return r;
    });
  }
  return Promise.resolve({ width: 0, height: 0 });
}

/** Renders Preview `id` when its command changed since the last render (always with `force`). */
export async function renderPreview(id: string, force = false): Promise<void> {
  const node = useGraph.getState().nodes.find((n) => n.id === id);
  if (node?.data.kind !== "preview") return;
  const time = (node.data as PreviewNodeData).time.trim();
  const cmd = previewCommand(graphNow(), id);
  const settings = useGraph.getState().settings;
  const key = cmd.error ? `!${cmd.error}` : `${settings.ffmpegPath}\n${cmd.args.join("\n")}`;
  const cur = usePreviews.getState().byId[id];
  if (!force && cur?.key === key) return;

  const gen = (generation.get(id) ?? 0) + 1;
  generation.set(id, gen);
  if (cmd.error) {
    if (cur?.status === "rendering") void ipc.cancelFrame(procKey(id));
    patch(id, { status: "error", error: cmd.error, key, args: undefined });
    return;
  }
  patch(id, { status: "rendering", error: undefined, key, args: cmd.args });
  try {
    const blob = await ipc.renderFrame(procKey(id), cmd.args, settings);
    if (generation.get(id) !== gen) return;
    const size = await imageSize(blob);
    if (generation.get(id) !== gen) return;
    const old = usePreviews.getState().byId[id]?.url;
    if (old) URL.revokeObjectURL(old);
    patch(id, { status: "ok", url: URL.createObjectURL(blob), ...size, time });
  } catch (e) {
    if (generation.get(id) !== gen) return;
    const msg = String(e instanceof Error ? e.message : e);
    patch(id, { status: "error", error: msg === "cancelled" ? "Cancelled." : msg });
  }
}

/** Stops a running render; the node keeps its last image. */
export function cancelPreview(id: string) {
  clearTimeout(timers.get(id));
  generation.set(id, (generation.get(id) ?? 0) + 1);
  if (usePreviews.getState().byId[id]?.status === "rendering") {
    void ipc.cancelFrame(procKey(id));
    patch(id, { status: "idle", key: undefined });
  }
}

function forget(id: string) {
  cancelPreview(id);
  timers.delete(id);
  generation.delete(id);
  const url = usePreviews.getState().byId[id]?.url;
  if (url) URL.revokeObjectURL(url);
  usePreviews.setState((s) => {
    const byId = { ...s.byId };
    delete byId[id];
    return { byId, openId: s.openId === id ? undefined : s.openId };
  });
}

export function cancelAllPreviews() {
  for (const id of Object.keys(usePreviews.getState().byId)) cancelPreview(id);
}

function schedule(id: string) {
  clearTimeout(timers.get(id));
  timers.set(
    id,
    setTimeout(() => {
      timers.delete(id);
      void renderPreview(id);
    }, AUTO_DELAY_MS),
  );
}

/** Re-renders auto Previews shortly after the graph or the ffmpeg path changes; drops state of deleted ones. */
export function startPreviews() {
  const sync = () => {
    const previews = useGraph.getState().nodes.filter((n) => n.data.kind === "preview");
    const live = new Set(previews.map((n) => n.id));
    for (const id of Object.keys(usePreviews.getState().byId)) if (!live.has(id)) forget(id);
    for (const n of previews) {
      if ((n.data as PreviewNodeData).auto) schedule(n.id);
      else clearTimeout(timers.get(n.id));
    }
  };
  sync();
  return useGraph.subscribe((s, prev) => {
    if (s.nodes === prev.nodes && s.edges === prev.edges && s.settings.ffmpegPath === prev.settings.ffmpegPath) return;
    sync();
  });
}
