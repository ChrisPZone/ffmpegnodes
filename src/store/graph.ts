import { addEdge, type Connection, type Edge, type EdgeChangeset, type Node, type NodeChangeset } from "@xyflow/react";
import { create } from "zustand";
import * as ipc from "../ipc/ffmpeg";
import type { AiSettings } from "../ai/providers";
import type { Settings } from "../ipc/ffmpeg";
import { PROJECT_VERSION, type Capabilities, type FilterNodeData, type GNode, type GpuInfo, type Graph, type InputNodeData, type NodeData, type ParamValues, type ProjectFile, type QuickFix } from "../model/types";
import { findPad, newEncoderParamsData, newInputData, newSelectorData, normalizeMuxerSlots, PARAMS_PAD } from "../nodes/defs";
import { parseFilterHelp, type FilterHelp } from "../nodes/defs/generic";
import { detectedParams, detectedState, letterboxOptions, letterboxSource } from "../model/letterbox";
import { detectSequence, inputDemuxArgs, isImageFile, isSequencePattern, sequenceFromPattern, splitPath, type SequenceInfo } from "../model/sequence";
import { arrange, type Measure } from "../model/arrange";
import { checkConnection } from "../validation/connections";
import { duplicateNodes } from "./duplicate";
import { previewsFor } from "./addPreview";
import { insertHdr10Plus } from "./addHdr10Plus";
import { insertSelectors } from "./addSelectors";
import { readStored, storageKey } from "./storage";
import { emptyHistory, pushStep, restoreEdges, restoreNodes, stepBack, stepForward, type History, type Snapshot } from "./history";
import type { OutStreamInfo, ProgressInfo } from "../ui/jobInfo";
import type { JobDevices } from "../model/devices";

export type AppNode = Node<NodeData>;

/** A part of a job besides the encode (HDR10+ analysis, inject …), shown as a row in its popup. */
export interface JobStep {
  key: string;
  label: string;
  /** Tooltip of the label (e.g. the full path a shortened label names). */
  title?: string;
  state: "waiting" | "running" | "done" | "failed" | "cancelled";
  /** 0..1; undefined when unknown */
  progress?: number;
  detail?: string;
}

/** A command a job started, as passed to the process (no shell). */
export interface JobCommand {
  label: string;
  program: string;
  args: string[];
  /** Commands of one step that runs many (black-bar samples): the popup shows the first one. */
  group?: string;
}

export interface JobState extends Partial<Omit<ProgressInfo, "progress">> {
  id: string;
  /** Short number shown in the UI ("Job 2"). */
  seq: number;
  running: boolean;
  /** Stop was clicked; ffmpeg is finishing the file. */
  stopping?: boolean;
  progress: number; // 0..1, NaN when unknown
  /** Expected output duration in seconds. */
  duration?: number;
  /** Input and output paths as they were when the job started. */
  inputs: string[];
  outputs: string[];
  /** Where the work runs (from the graph at start). */
  devices?: JobDevices;
  /** Output streams as ffmpeg reported them on stderr. */
  streams: OutStreamInfo[];
  /** Every command the job started, in start order. */
  commands?: JobCommand[];
  /** HDR10+ jobs: the steps around the encode, in order ("encode" is one of them). */
  steps?: JobStep[];
  log: string[];
  result?: "success" | "failed" | "cancelled";
  startedAt: number;
  endedAt?: number;
  minimized?: boolean;
  /** Stacking order of the popup; the highest is in front. */
  z: number;
  /** Part of this batch: shown in the batch popup, its own popup only on request. */
  batchId?: string;
}

/** One file of a batch run. */
export interface BatchItem {
  path: string;
  state: "queued" | "preparing" | "ready" | "running" | "done" | "failed" | "skipped" | "cancelled";
  jobId?: string;
  outputs?: string[];
  /** Why it failed or was skipped. */
  error?: string;
  /** Index into BatchState.lanes. */
  lane?: number;
}

export interface BatchState {
  id: string;
  seq: number;
  items: BatchItem[];
  /** One per lane: the GPU it runs on, or undefined (as drawn). */
  lanes: (number | undefined)[];
  running: boolean;
  stopping?: boolean;
  startedAt: number;
  endedAt?: number;
  minimized?: boolean;
  z: number;
}

interface State {
  nodes: AppNode[];
  edges: Edge[];
  selectedId?: string;
  caps?: Capabilities;
  capsError?: string;
  /** Set when ffprobe cannot be started (checked with the capabilities). */
  ffprobeError?: string;
  settings: Settings;
  projectPath?: string;
  /** Jobs in start order; finished ones stay until their popup is closed. */
  jobs: JobState[];
  /** Batch runs (one graph over an Input's batch list), in start order. */
  batches: BatchState[];
  /** Job whose log the dock shows (defaults to the newest). */
  logJobId?: string;
  /** Bumped when a popup asks the dock to show its log. */
  logNonce: number;
  toast?: string;
  /** Bumped when the whole graph is replaced; the canvas re-fits the view. */
  fitNonce: number;
  /** Undo / redo steps of this window (see store/history). */
  history: History;
  /** The opened document the graph belongs to; New / Open / Wizard start a new one. */
  doc: number;

  onNodesChange: (c: NodeChangeset<AppNode>) => void;
  onEdgesChange: (c: EdgeChangeset) => void;
  onConnect: (c: Connection) => void;
  /**
   * Adds a node (selected). An encoder also gets a new parameters node wired to it,
   * unless `withParams` is false. Returns the id of `data`'s node.
   */
  addNode: (data: NodeData, position: { x: number; y: number }, opts?: { withParams?: boolean }) => string;
  /** Duplicates the selected nodes (or `ids`) with all settings; the copies become the selection. Returns their ids. */
  duplicate: (opts?: { withInputs?: boolean; ids?: string[] }) => string[];
  /** Adds a Preview above each selected node (or `ids`) that has a video frames output, wired to it. Returns their ids. */
  addPreviews: (ids?: string[]) => string[];
  /** An HDR10+ node between a video encoder and its Outputs; returns its id. */
  addHdr10Plus: (encoderId: string) => string | undefined;
  /** Routes every stream wired from an Input through a Stream Selector (see store/addSelectors). */
  addSelectors: (inputId: string) => void;
  /** Deletes nodes and their wires. */
  removeNodes: (ids: string[]) => void;
  /**
   * Changes a node's data. It is an undo step, merged into the open field edit while a text field
   * has focus; pass `history: false` for results of background work (probe, detection …).
   */
  updateData: (id: string, patch: Partial<NodeData> | ((d: NodeData) => NodeData), opts?: { history?: false }) => void;
  select: (id?: string) => void;
  applyFix: (fix: QuickFix) => void;
  probeInput: (id: string) => Promise<void>;
  loadCaps: () => Promise<void>;
  /** Measures the black bars for a Remove-letterbox node and writes them into its params. */
  detectLetterbox: (id: string) => Promise<void>;
  /** Reads `ffmpeg -h filter=<name>` for a generic filter node that has no options yet. */
  loadFilterHelp: (id: string) => Promise<void>;
  /** NVIDIA GPUs (CUDA order). Loaded lazily the first time a GPU picker is shown. */
  gpus?: GpuInfo[];
  gpusState?: "loading" | "ok" | "error";
  gpusError?: string;
  loadGpus: (force?: boolean) => Promise<void>;
  /** GPUs in Vulkan order (differs from CUDA's). Loaded lazily the first time a Vulkan GPU picker is shown. */
  vulkanGpus?: GpuInfo[];
  vulkanGpusState?: "loading" | "ok" | "error";
  vulkanGpusError?: string;
  loadVulkanGpus: (force?: boolean) => Promise<void>;
  setSettings: (s: Settings) => void;
  /** Changes only the canvas zoom step (no ffmpeg reload). */
  setZoomStep: (percent: number) => void;
  /** Changes only the AI service (no ffmpeg reload). */
  setAi: (ai: AiSettings) => void;
  /** Replaces the graph (New / Open / Wizard); an undo step unless `history` is false. */
  setGraph: (g: Graph, projectPath?: string, opts?: { history?: false }) => void;
  /** Puts a changed version of the same graph in place (positions and selection stay), as one undo step. */
  replaceGraph: (g: Graph) => void;
  /** Adds a graph's nodes and wires (they may wire to existing nodes) as the new selection; the view re-fits. */
  insertGraph: (g: Graph) => void;
  /** Moves every node into tidy columns (see model/arrange); the view re-fits. */
  arrangeNodes: (measure?: Measure) => void;
  addJob: (job: JobState) => void;
  updateJob: (id: string, fn: (j: JobState) => Partial<JobState>) => void;
  removeJob: (id: string) => void;
  /** Brings a job's popup to the front (and restores it when minimized). */
  focusJob: (id: string) => void;
  setLogJob: (id?: string) => void;
  addBatch: (b: BatchState) => void;
  updateBatch: (id: string, fn: (b: BatchState) => Partial<BatchState>) => void;
  updateBatchItem: (id: string, index: number, patch: Partial<BatchItem>) => void;
  removeBatch: (id: string) => void;
  focusBatch: (id: string) => void;
  showToast: (msg?: string) => void;
  undo: () => void;
  redo: () => void;
  /** Records the graph as it is now as an undo step, before an edit that is not a store action. */
  recordStep: () => void;
  /** A text field got focus: its changes until `endFieldEdit` become one undo step. */
  beginFieldEdit: () => void;
  endFieldEdit: () => void;
}

const SETTINGS_KEY = storageKey("settings");
function saveSettings(settings: Settings) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    /* ignore */
  }
}
/** Highest popup z of jobs and batches (they share one stack). */
const topZ = (jobs: JobState[], batches: BatchState[]) => [...jobs, ...batches].reduce((m, j) => Math.max(m, j.z), 0);
/** Parsed filter help per ffmpeg path + filter name, shared by all nodes of a session. */
const helpCache = new Map<string, Promise<FilterHelp>>();

/** `ffmpeg -h filter=<name>`, parsed; one read per ffmpeg and filter per session. */
export function filterHelpFor(name: string, settings: Settings): Promise<FilterHelp> {
  const k = `${settings.ffmpegPath}|${name}`;
  let p = helpCache.get(k);
  if (!p) {
    p = ipc.filterHelp(name, settings).then(parseFilterHelp);
    helpCache.set(k, p);
    p.catch(() => helpCache.delete(k)); // retry next time
  }
  return p;
}
const AUTOSAVE_KEY = storageKey("autosave");

/**
 * Where a window autosaves: the main window in localStorage (restored after a restart), windows
 * opened with "New window" in their own sessionStorage, so windows don't overwrite each other.
 */
export function autosaveStore(search: string): "local" | "session" {
  return new URLSearchParams(search).get("window") === "new" ? "session" : "local";
}
function autosaveStorage(): Storage {
  return autosaveStore(location.search) === "session" ? sessionStorage : localStorage;
}

function loadJSON<T>(key: string): T | undefined {
  try {
    const v = readStored(key);
    return v ? (JSON.parse(v) as T) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Keep edges and dynamic pads consistent: drop edges to pads that no longer exist,
 * keep one edge per input pad, and normalize muxer slots.
 */
export function reconcile(nodes: AppNode[], edges: Edge[]): { nodes: AppNode[]; edges: Edge[] } {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const seenTarget = new Set<string>();
  const kept: Edge[] = [];
  for (const e of [...edges].reverse()) {
    const s = byId.get(e.source);
    const t = byId.get(e.target);
    if (!findPad(s as GNode | undefined, e.sourceHandle, "source") || !findPad(t as GNode | undefined, e.targetHandle, "target")) continue;
    const k = `${e.target}|${e.targetHandle}`;
    if (seenTarget.has(k)) continue; // later edge wins
    seenTarget.add(k);
    kept.unshift(e);
  }
  let changed = false;
  const nextNodes = nodes.map((n) => {
    if (n.data.kind !== "muxer") return n;
    const d = normalizeMuxerSlots(n.data, n.id, kept);
    if (!d) return n;
    changed = true;
    return { ...n, data: d };
  });
  return { nodes: changed ? nextNodes : nodes, edges: kept.length === edges.length && kept.every((e, i) => e === edges[i]) ? edges : kept };
}

let idCounter = Date.now() % 100000;
export const newId = (kind: string) => `${kind}-${(idCounter++).toString(36)}`;
let docCounter = 0;

export const useGraph = create<State>((set, get) => {
  /** A focused text field: the graph before its first change, once there was one. */
  let edit: { before?: Snapshot } | undefined;
  /** One user action can call several store actions in a row (delete: nodes, then wires); they make one step. */
  let stepOpen = false;
  /** A node drag is one step, recorded when it starts. */
  let dragging = false;

  const snapshot = (): Snapshot => ({ nodes: get().nodes, edges: get().edges, doc: get().doc });
  const push = (s: Snapshot) => set({ history: pushStep(get().history, s) });
  /** Records the open field edit's step; the field stays open for further typing. */
  const flushEdit = () => {
    if (!edit?.before) return;
    push(edit.before);
    edit.before = undefined;
  };
  /** Call before changing nodes or edges. `field`: a data change, which a focused text field collects. */
  const record = (field = false) => {
    if (field && edit) {
      edit.before ??= snapshot();
      return;
    }
    flushEdit();
    if (stepOpen) return;
    stepOpen = true;
    queueMicrotask(() => (stepOpen = false));
    push(snapshot());
  };
  const restore = (history: History, to: Snapshot) => {
    const s = get();
    const nodes = restoreNodes(to.nodes, new Set(s.nodes.filter((n) => n.selected).map((n) => n.id)));
    const edges = restoreEdges(to.edges, new Set(s.edges.filter((e) => e.selected).map((e) => e.id)));
    const selectedId = nodes.some((n) => n.id === s.selectedId) ? s.selectedId : undefined;
    if (to.doc === s.doc) {
      set({ nodes, edges, selectedId, history });
      return;
    }
    // across New / Open: that document's project path comes back, and the view re-fits
    const paths = { ...history.paths, [s.doc]: s.projectPath };
    set({ nodes, edges, selectedId, doc: to.doc, projectPath: paths[to.doc], fitNonce: s.fitNonce + 1, history: { ...history, paths } });
  };

  return {
    nodes: [],
    edges: [],
    fitNonce: 0,
    history: emptyHistory(),
    doc: docCounter,
    jobs: [],
    batches: [],
    logNonce: 0,
    settings: loadJSON<Settings>(SETTINGS_KEY) ?? { ffmpegPath: "", ffprobePath: "" },

    onNodesChange: (changes) => {
      const removed = changes.getByType("remove").length > 0;
      const moves = changes.getByType("position");
      const dragMove = moves.some((c) => c.dragging);
      // a drag is one step, recorded when it starts; a move without a drag (arrow keys) is one each
      const keyMove = !dragging && moves.some((c) => !c.dragging && c.position);
      if (removed || changes.getByType("add").length || changes.getByType("replace").length || (dragMove && !dragging) || keyMove) record();
      if (dragMove) dragging = true;
      else if (moves.some((c) => c.dragging === false)) dragging = false;
      const nodes = changes.applyTo(get().nodes);
      const selects = changes.getByType("select");
      const sel = selects.find((c) => c.selected);
      const desel = selects.find((c) => !c.selected && c.id === get().selectedId);
      const selectedId = sel ? sel.id : desel ? undefined : get().selectedId;
      if (removed) set({ ...reconcile(nodes, get().edges), selectedId: nodes.some((n) => n.id === selectedId) ? selectedId : undefined });
      else set({ nodes, selectedId });
    },

    onEdgesChange: (changes) => {
      if (changes.getByType("remove").length || changes.getByType("add").length || changes.getByType("replace").length) record();
      const edges = changes.applyTo(get().edges);
      set(reconcile(get().nodes, edges));
    },

    onConnect: (c) => {
      const { nodes, edges } = get();
      const check = checkConnection({ nodes: nodes as GNode[], edges }, c);
      if (!check.ok) {
        if (check.reason) get().showToast(check.reason);
        return;
      }
      record();
      // An input pad takes one connection: replace whatever was there.
      const others = edges.filter((e) => !(e.target === c.target && e.targetHandle === c.targetHandle));
      const next = addEdge({ ...c, id: `e-${c.source}.${c.sourceHandle}-${c.target}.${c.targetHandle}` }, others);
      set(reconcile(nodes, next));
    },

    addNode: (data, position, opts) => {
      record();
      const id = newId(data.kind);
      const nodes: AppNode[] = [...get().nodes.map((n) => (n.selected ? { ...n, selected: false } : n)), { id, type: `ff-${data.kind}`, position, data, selected: true }];
      let edges = get().edges;
      if (data.kind === "encoder" && opts?.withParams !== false) {
        // every encoder starts with its own settings node, up-left of it
        const pid = newId("encparams");
        nodes.push({ id: pid, type: "ff-encparams", position: { x: position.x - 250, y: position.y - 60 }, data: newEncoderParamsData(data.media) });
        edges = [...edges, { id: `e-${pid}.${PARAMS_PAD}-${id}.${PARAMS_PAD}`, source: pid, sourceHandle: PARAMS_PAD, target: id, targetHandle: PARAMS_PAD }];
      }
      set({ nodes, edges, selectedId: id });
      return id;
    },

    duplicate: (opts) => {
      const { nodes, edges, selectedId } = get();
      const ids = opts?.ids ?? (nodes.some((n) => n.selected) ? nodes.filter((n) => n.selected).map((n) => n.id) : selectedId ? [selectedId] : []);
      if (!ids.length) return [];
      record();
      const r = duplicateNodes(nodes, edges, ids, { withInputs: opts?.withInputs, newId });
      const copies = r.nodes.map((n) => ({ ...n, selected: true }));
      const next = [...nodes.map((n) => (n.selected ? { ...n, selected: false } : n)), ...copies];
      set({ ...reconcile(next, [...edges, ...(r.edges as Edge[])]), selectedId: r.newIds[0] });
      return r.newIds;
    },

    addPreviews: (only) => {
      const { nodes, edges, selectedId } = get();
      const ids = only ?? (nodes.some((n) => n.selected) ? nodes.filter((n) => n.selected).map((n) => n.id) : selectedId ? [selectedId] : []);
      const r = previewsFor(nodes as GNode[], ids, newId);
      if (!r.nodes.length) {
        if (ids.length) get().showToast("No video frames output on the selected node.");
        return [];
      }
      record();
      const added: AppNode[] = r.nodes.map((n) => ({ ...n, type: "ff-preview", selected: true }) as AppNode);
      const next = [...nodes.map((n) => (n.selected ? { ...n, selected: false } : n)), ...added];
      set({ ...reconcile(next, [...edges, ...(r.edges as Edge[])]), selectedId: added[0].id });
      return added.map((n) => n.id);
    },

    addHdr10Plus: (encoderId) => {
      const { nodes, edges } = get();
      const r = insertHdr10Plus(nodes as GNode[], edges, encoderId, newId);
      if (!r.id) return undefined;
      record();
      const next = r.nodes.map((n) => (n.id === r.id ? { ...n, type: "ff-hdr10plus", selected: true } : (n as AppNode).selected ? { ...n, selected: false } : n)) as AppNode[];
      set({ ...reconcile(next, r.edges as Edge[]), selectedId: r.id });
      return r.id;
    },

    addSelectors: (inputId) => {
      const { nodes, edges } = get();
      const r = insertSelectors(nodes as GNode[], edges, inputId, newId);
      if (!r.ids.length) return;
      record();
      const next = r.nodes.map((n) => (r.ids.includes(n.id) ? { ...n, type: "ff-selector", selected: false } : n)) as AppNode[];
      set(reconcile(next, r.edges as Edge[]));
    },

    removeNodes: (ids) => {
      record();
      const nodes = get().nodes.filter((n) => !ids.includes(n.id));
      const edges = get().edges.filter((e) => !ids.includes(e.source) && !ids.includes(e.target));
      set({ ...reconcile(nodes, edges), selectedId: ids.includes(get().selectedId ?? "") ? undefined : get().selectedId });
    },

    updateData: (id, patch, opts) => {
      if (opts?.history !== false) record(true);
      const nodes = get().nodes.map((n) => {
        if (n.id !== id) return n;
        const data = typeof patch === "function" ? patch(n.data) : ({ ...n.data, ...patch } as NodeData);
        return { ...n, data };
      });
      set(reconcile(nodes, get().edges));
    },

    select: (id) => set({ selectedId: id, nodes: get().nodes.map((n) => ({ ...n, selected: n.id === id })) }),

    applyFix: (fix) => get().updateData(fix.nodeId, fix.patch as Partial<NodeData>),

    probeInput: async (id) => {
      const node = get().nodes.find((n) => n.id === id);
      if (!node || node.data.kind !== "input") return;
      const path = node.data.path.trim();
      if (!path) {
        get().updateData(id, { probe: undefined, probeError: undefined, probing: false } as Partial<InputNodeData>, { history: false });
        return;
      }
      get().updateData(id, { probing: true, probeError: undefined } as Partial<InputNodeData>, { history: false });
      try {
        const probe = await ipc.probeFile(path, get().settings, inputDemuxArgs(node.data.options, path));
        get().updateData(id, (d) => (d.kind === "input" && d.path.trim() === path ? { ...d, probe, probedPath: path, probing: false, probeError: undefined } : d), { history: false });
      } catch (e) {
        get().updateData(id, (d) => (d.kind === "input" && d.path.trim() === path ? { ...d, probe: undefined, probing: false, probeError: String(e) } : d), { history: false });
      }
    },

    loadCaps: async () => {
      const settings = get().settings;
      await Promise.all([
        ipc.getCapabilities(settings).then(
          (caps) => set({ caps, capsError: undefined }),
          (e) => set({ caps: undefined, capsError: String(e) }),
        ),
        ipc.ffprobeVersion(settings).then(
          () => set({ ffprobeError: undefined }),
          (e) => set({ ffprobeError: String(e) }),
        ),
      ]);
    },

    detectLetterbox: async (id) => {
      const node = get().nodes.find((n) => n.id === id);
      if (node?.data.kind !== "filter" || node.data.letterbox?.running) return;
      const setState = (st: FilterNodeData["letterbox"], params?: ParamValues) =>
        get().updateData(id, (d) => (d.kind === "filter" ? { ...d, letterbox: st, params: params ? { ...d.params, ...params } : d.params } : d), { history: false });
      const src = letterboxSource({ nodes: get().nodes as GNode[], edges: get().edges }, id);
      const path = src?.input.data.path.trim() ?? "";
      const duration = Number(src?.stream?.duration ?? src?.input.data.probe?.format.duration);
      const width = src?.stream?.width ?? 0;
      const height = src?.stream?.height ?? 0;
      if (!src || !path || !width || !height) {
        setState({ error: "Connect a probed video stream from an Input first." });
        return;
      }
      setState({ ...node.data.letterbox, running: true, error: undefined });
      try {
        const r = await ipc.detectLetterbox({ path, inputArgs: inputDemuxArgs(src.input.data.options, path), duration, width, height, options: letterboxOptions(node.data.params) }, get().settings);
        setState(detectedState(path, r), detectedParams(node.data.params, r));
      } catch (e) {
        setState({ error: String(e) });
      }
    },

    loadFilterHelp: async (id) => {
      const node = get().nodes.find((n) => n.id === id);
      const spec = node?.data.kind === "filter" ? node.data.generic : undefined;
      if (!spec || spec.help || spec.error) return;
      const name = spec.name;
      const p = filterHelpFor(name, get().settings);
      const apply = (patch: { help?: FilterHelp; error?: string }) =>
        get().updateData(id, (d) => (d.kind === "filter" && d.generic?.name === name && !d.generic.help ? { ...d, generic: { ...d.generic, ...patch } } : d), { history: false });
      try {
        apply({ help: await p, error: undefined });
      } catch (e) {
        apply({ error: String(e) });
      }
    },

    loadGpus: async (force) => {
      const st = get().gpusState;
      if (!force && (st === "loading" || st === "ok")) return;
      set({ gpusState: "loading" });
      if (!get().caps) await get().loadCaps();
      const encoder = get().caps?.encoders.find((e) => /_nvenc$/.test(e.name))?.name;
      if (!encoder) {
        set({ gpus: undefined, gpusState: "error", gpusError: "This ffmpeg build has no NVIDIA (nvenc) encoder." });
        return;
      }
      try {
        set({ gpus: await ipc.listGpus(encoder, get().settings), gpusState: "ok", gpusError: undefined });
      } catch (e) {
        set({ gpus: undefined, gpusState: "error", gpusError: String(e) });
      }
    },

    loadVulkanGpus: async (force) => {
      const st = get().vulkanGpusState;
      if (!force && (st === "loading" || st === "ok")) return;
      set({ vulkanGpusState: "loading" });
      try {
        set({ vulkanGpus: await ipc.listVulkanGpus(get().settings), vulkanGpusState: "ok", vulkanGpusError: undefined });
      } catch (e) {
        set({ vulkanGpus: undefined, vulkanGpusState: "error", vulkanGpusError: String(e) });
      }
    },

    setSettings: (settings) => {
      set({ settings, gpus: undefined, gpusState: undefined, vulkanGpus: undefined, vulkanGpusState: undefined });
      saveSettings(settings);
      void get().loadCaps();
    },

    setZoomStep: (zoomStep) => {
      const settings = { ...get().settings, zoomStep };
      set({ settings });
      saveSettings(settings);
    },

    setAi: (ai) => {
      const settings = { ...get().settings, ai };
      set({ settings });
      saveSettings(settings);
    },

    setGraph: (g, projectPath, opts) => {
      if (opts?.history !== false) record();
      const s = get();
      const nodes: AppNode[] = g.nodes.map((n) => ({ id: n.id, type: `ff-${n.data.kind}`, position: n.position, data: n.data }));
      // remember the left document's path for undo
      const history = { ...s.history, paths: { ...s.history.paths, [s.doc]: s.projectPath } };
      set({ ...reconcile(nodes, g.edges.map((e) => ({ ...e }))), selectedId: undefined, projectPath, fitNonce: s.fitNonce + 1, doc: ++docCounter, history });
    },

    replaceGraph: (g) => {
      record();
      const old = new Map(get().nodes.map((n) => [n.id, n]));
      const nodes: AppNode[] = g.nodes.map((n) => ({ ...(old.get(n.id) ?? { id: n.id, position: n.position }), type: `ff-${n.data.kind}`, data: n.data }));
      set(reconcile(nodes, g.edges.map((e) => ({ ...e }))));
    },

    insertGraph: (g) => {
      record();
      const added: AppNode[] = g.nodes.map((n) => ({ id: n.id, type: `ff-${n.data.kind}`, position: n.position, data: n.data, selected: true }));
      const next = [...get().nodes.map((n) => (n.selected ? { ...n, selected: false } : n)), ...added];
      set({ ...reconcile(next, [...get().edges, ...g.edges.map((e) => ({ ...e }))]), selectedId: undefined, fitNonce: get().fitNonce + 1 });
    },

    arrangeNodes: (measure) => {
      const { nodes, edges, fitNonce } = get();
      const to = arrange({ nodes: nodes as GNode[], edges }, measure);
      const moved = nodes.some((n) => to.get(n.id)!.x !== n.position.x || to.get(n.id)!.y !== n.position.y);
      if (moved) {
        record();
        set({ nodes: nodes.map((n) => ({ ...n, position: to.get(n.id)! })) });
      }
      set({ fitNonce: fitNonce + 1 });
    },

    addJob: (job) => set({ jobs: [...get().jobs, { ...job, z: topZ(get().jobs, get().batches) + 1 }], logJobId: job.id, logNonce: get().logNonce + 1 }),
    updateJob: (id, fn) => set({ jobs: get().jobs.map((j) => (j.id === id ? { ...j, ...fn(j) } : j)) }),
    removeJob: (id) => {
      const { jobs, logJobId } = get();
      if (jobs.find((j) => j.id === id)?.running) return;
      set({ jobs: jobs.filter((j) => j.id !== id), logJobId: logJobId === id ? undefined : logJobId });
    },
    focusJob: (id) => {
      const jobs = get().jobs;
      const j = jobs.find((x) => x.id === id);
      if (!j || (!j.minimized && j.z === topZ(jobs, get().batches))) return;
      set({ jobs: jobs.map((x) => (x.id === id ? { ...x, minimized: false, z: topZ(jobs, get().batches) + 1 } : x)) });
    },
    setLogJob: (logJobId) => set({ logJobId, logNonce: get().logNonce + 1 }),

    addBatch: (b) => set({ batches: [...get().batches, { ...b, z: topZ(get().jobs, get().batches) + 1 }] }),
    updateBatch: (id, fn) => set({ batches: get().batches.map((b) => (b.id === id ? { ...b, ...fn(b) } : b)) }),
    updateBatchItem: (id, index, patch) =>
      set({ batches: get().batches.map((b) => (b.id === id ? { ...b, items: b.items.map((it, i) => (i === index ? { ...it, ...patch } : it)) } : b)) }),
    removeBatch: (id) => {
      const { batches, jobs } = get();
      if (batches.find((b) => b.id === id)?.running) return;
      // its finished jobs go with it
      set({ batches: batches.filter((b) => b.id !== id), jobs: jobs.filter((j) => j.batchId !== id || j.running) });
    },
    focusBatch: (id) => {
      const b = get().batches.find((x) => x.id === id);
      if (!b) return;
      const top = topZ(get().jobs, get().batches);
      if (!b.minimized && b.z === top) return;
      set({ batches: get().batches.map((x) => (x.id === id ? { ...x, minimized: false, z: top + 1 } : x)) });
    },

    showToast: (toast) => {
      set({ toast });
      if (toast) setTimeout(() => get().toast === toast && set({ toast: undefined }), 3500);
    },

    undo: () => {
      flushEdit();
      const r = stepBack(get().history, snapshot());
      if (r) restore(r.history, r.to);
    },
    redo: () => {
      flushEdit();
      const r = stepForward(get().history, snapshot());
      if (r) restore(r.history, r.to);
    },
    recordStep: () => record(),
    beginFieldEdit: () => {
      flushEdit();
      edit = {};
    },
    endFieldEdit: () => {
      flushEdit();
      edit = undefined;
    },
  };
});

// ---------------------------------------------------------------- project files

/**
 * The image sequence an Input path belongs to: for a numbered image file, the sequence around
 * it; for a pattern (`shot_%04d.exr`), the files it names. Null when there is none.
 */
export async function scanSequence(path: string): Promise<SequenceInfo | null> {
  const { dir, name } = splitPath(path.trim());
  const pattern = isSequencePattern(name);
  if (!name || (!pattern && !isImageFile(name))) return null;
  const entries = await ipc.listDir(dir || ".");
  return pattern ? sequenceFromPattern(name, entries) : detectSequence(name, entries);
}

export function toProject(nodes: AppNode[], edges: Edge[]): ProjectFile {
  return {
    app: "ffmpegnodes",
    version: PROJECT_VERSION,
    nodes: nodes.map((n) => {
      const data = { ...n.data } as Record<string, unknown>;
      delete data.probing;
      return { id: n.id, position: n.position, data: data as unknown as NodeData };
    }),
    edges: edges.map(({ id, source, sourceHandle, target, targetHandle }) => ({ id, source, sourceHandle, target, targetHandle })),
  };
}

export function parseProject(text: string): ProjectFile {
  const p = JSON.parse(text) as ProjectFile;
  const known = p.app === "ffmpegnodes" || p.app === "ffmpeg-node-gui"; // the latter: saved before the rename
  if (!known || !Array.isArray(p.nodes) || !Array.isArray(p.edges)) throw new Error("Not an ffmpegnodes graph file.");
  if (p.version > PROJECT_VERSION) throw new Error(`Project version ${p.version} is newer than this app supports.`);
  // fill in options added after a file was saved
  const defaults = newInputData("").options;
  for (const n of p.nodes) {
    if (n.data?.kind === "input") n.data = { ...n.data, options: { ...defaults, ...n.data.options } };
    if (n.data?.kind === "selector") n.data = { ...newSelectorData(n.data.media), ...n.data };
  }
  return p;
}

export function startAutosave() {
  let t: ReturnType<typeof setTimeout> | undefined;
  return useGraph.subscribe((s, prev) => {
    if (s.nodes === prev.nodes && s.edges === prev.edges) return;
    clearTimeout(t);
    t = setTimeout(() => {
      try {
        autosaveStorage().setItem(AUTOSAVE_KEY, JSON.stringify(toProject(s.nodes, s.edges)));
      } catch {
        /* ignore */
      }
    }, 500);
  });
}

export function restoreAutosave(): boolean {
  const text = (() => {
    try {
      // readStored also reads the pre-rename key; only the main window used that one
      return autosaveStore(location.search) === "session" ? sessionStorage.getItem(AUTOSAVE_KEY) : readStored(AUTOSAVE_KEY);
    } catch {
      return null;
    }
  })();
  if (!text) return false;
  try {
    useGraph.getState().setGraph(parseProject(text), undefined, { history: false });
    return true;
  } catch {
    return false;
  }
}


