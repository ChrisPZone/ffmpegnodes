import { useReactFlow } from "@xyflow/react";
import { useEffect, useState } from "react";
import * as ipc from "../ipc/ffmpeg";
import { parseProject, toProject, useGraph } from "../store/graph";
import { useDerived } from "./derived";
import { canvasMeasure } from "./canvasMeasure";
import { startRun } from "./run";
import { startBatch } from "./batch";
import { batchInput } from "../batch/prepare";
import { batchCounts, batchStatusClass } from "./BatchPanel";
import { statusClass, statusText } from "./JobPanels";
import { deviceSummary } from "../model/devices";
import { DEFAULT_ZOOM_STEP, ZOOM_STEP_RANGE } from "./wheelZoom";
import { WizardDialog } from "../wizard/WizardDialog";
import { ImportCommandDialog } from "./ImportCommandDialog";
import { AskAiDialog } from "./AskAiDialog";
import { AiSetupDialog } from "./AiSetupDialog";
import { aiProvider, aiReady } from "../ai/providers";
import { GpuDialog } from "./GpuDialog";
import { RELEASES_URL } from "../ipc/updater";
import { checkUpdates, installUpdate, useUpdates } from "./updates";
import { answerStarPrompt, REPO_URL, useStarPrompt } from "./starPrompt";

/** Asks before the graph on the canvas is replaced; true when it is empty or the user agrees. */
export async function confirmDiscard(): Promise<boolean> {
  if (!useGraph.getState().nodes.length) return true;
  return ipc.confirmDialog("Discard the current graph?", { title: "Discard graph", okLabel: "Discard", cancelLabel: "Cancel" });
}

export function Toolbar() {
  const { ser, errors, graph } = useDerived();
  const rf = useReactFlow();
  const allJobs = useGraph((s) => s.jobs);
  const jobs = allJobs.filter((j) => !j.batchId);
  const batches = useGraph((s) => s.batches);
  const focusBatch = useGraph((s) => s.focusBatch);
  const hasBatch = !!batchInput(graph);
  const focusJob = useGraph((s) => s.focusJob);
  const gpus = useGraph((s) => s.gpus);
  const caps = useGraph((s) => s.caps);
  const capsError = useGraph((s) => s.capsError);
  const ffprobeError = useGraph((s) => s.ffprobeError);
  const missing = missingTools(capsError, ffprobeError);
  // hidden with × until the next check finds a different problem
  const [dismissed, setDismissed] = useState<string>();
  const projectPath = useGraph((s) => s.projectPath);
  const canUndo = useGraph((s) => s.history.past.length > 0);
  const canRedo = useGraph((s) => s.history.future.length > 0);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [askOpen, setAskOpen] = useState(false);
  const [gpuOpen, setGpuOpen] = useState(false);
  const updates = useUpdates();
  const showUpdate = !missing && !settingsOpen && updates.update && updates.dismissed !== updates.update.version && updates.status !== "latest" && updates.status !== "checking";
  const starPrompt = useStarPrompt((s) => s.show);
  const showStar = starPrompt && !missing && !settingsOpen && !showUpdate;

  const saveAs = async () => {
    const st = useGraph.getState();
    const path = await ipc.pickSaveFile(st.projectPath ?? "graph.ffmpegnodes.json", ipc.PROJECT_FILTERS);
    if (!path) return;
    await save(path);
  };
  const save = async (path: string) => {
    const st = useGraph.getState();
    try {
      await ipc.writeTextFile(path, JSON.stringify(toProject(st.nodes, st.edges), null, 2));
      useGraph.setState({ projectPath: path });
      st.showToast(`Saved ${path}`);
    } catch (e) {
      st.showToast(String(e));
    }
  };
  const open = async () => {
    const st = useGraph.getState();
    const path = await ipc.pickOpenFile(ipc.PROJECT_FILTERS);
    if (!path) return;
    try {
      const project = parseProject(await ipc.readTextFile(path));
      if (!(await confirmDiscard())) return;
      st.setGraph(project, path);
      // files may have changed since the project was saved
      for (const n of useGraph.getState().nodes) if (n.data.kind === "input" && n.data.path) void useGraph.getState().probeInput(n.id);
    } catch (e) {
      st.showToast(String(e));
    }
  };
  const newProject = async () => {
    if (!(await confirmDiscard())) return;
    useGraph.getState().setGraph({ nodes: [], edges: [] });
  };

  const newWindow = () => {
    ipc.openNewWindow().catch((e) => useGraph.getState().showToast(`Could not open a window: ${e}`));
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === "n") {
        e.preventDefault();
        newWindow();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <header className="toolbar">
      <span className="brand">ffmpeg<b>nodes</b></span>
      <button onClick={newWindow} title="Open another ffmpegnodes window with its own graph (Ctrl+Shift+N)">New window</button>
      <button onClick={newProject}>New graph</button>
      <button onClick={() => setWizardOpen(true)} title="Build a recode graph for one file step by step">Wizard…</button>
      <button onClick={() => setImportOpen(true)} title="Turn an ffmpeg command into nodes, or change this graph to match it">Paste command…</button>
      <button onClick={() => setAskOpen(true)} title="Describe a change and let your AI service write it into the graph">Ask AI…</button>
      <button onClick={() => setGpuOpen(true)} disabled={!graph.nodes.length} title="Move decoding, filters and encoding of this graph to CUDA or Vulkan">Switch to GPU…</button>
      <button onClick={open}>Open…</button>
      <button onClick={() => (projectPath ? save(projectPath) : saveAs())}>Save</button>
      <button onClick={saveAs}>Save as…</button>
      <span className="project muted" title={projectPath}>{projectPath?.split(/[\\/]/).pop() ?? "unsaved"}</span>
      <span className="spacer" />
      <button onClick={() => useGraph.getState().undo()} disabled={!canUndo} title="Undo (Ctrl+Z)">Undo</button>
      <button onClick={() => useGraph.getState().redo()} disabled={!canRedo} title="Redo (Ctrl+Shift+Z or Ctrl+Y)">Redo</button>
      <button onClick={() => useGraph.getState().arrangeNodes(canvasMeasure(rf))} disabled={!graph.nodes.length} title="Tidy up: put all nodes in columns from the Inputs to the Outputs">Arrange</button>
      <span className="spacer" />
      {(jobs.length > 0 || batches.length > 0) && (
        <div className="job-pills">
          {batches.map((b) => {
            const c = batchCounts(b);
            return (
              <button
                key={b.id}
                className={`job-pill ${batchStatusClass(b)}${b.minimized ? " minimized" : ""}`}
                onClick={() => focusBatch(b.id)}
                title={`Batch ${b.seq}: ${c.finished} of ${b.items.length} files${c.failed ? `, ${c.failed} failed` : ""}`}
              >
                <span className="fill" style={{ width: `${(c.finished / Math.max(1, b.items.length)) * 100}%` }} />
                <span>B{b.seq}</span>
                <span>
                  {c.finished}/{b.items.length}
                </span>
              </button>
            );
          })}
          {jobs.map((j) => {
            const pct = Number.isFinite(j.progress) ? Math.round(j.progress * 100) : undefined;
            return (
              <button
                key={j.id}
                className={`job-pill ${statusClass(j)}${j.minimized ? " minimized" : ""}`}
                onClick={() => focusJob(j.id)}
                title={[`Job ${j.seq}: ${statusText(j)}`, ...(j.devices ? [deviceSummary(j.devices, gpus)] : []), ...j.outputs].join("\n")}
              >
                <span className="fill" style={{ width: `${pct ?? (j.running ? 0 : 100)}%` }} />
                <span>#{j.seq}</span>
                <span>{j.running ? (pct !== undefined ? `${pct}%` : "running") : statusText(j)}</span>
                {j.running && j.speed && <span className="muted">{j.speed}</span>}
              </button>
            );
          })}
        </div>
      )}
      <button className="primary" onClick={() => void startRun(ser, errors)} disabled={errors > 0 || ser.outputs.length === 0} title={errors ? "Fix problems first" : allJobs.some((j) => j.running) ? "Run another job" : "Run ffmpeg"}>
        ▶ Run
      </button>
      {hasBatch && (
        <button onClick={() => void startBatch()} disabled={errors > 0} title={errors ? "Fix problems first" : "Run the graph on every file of the Input's batch list"}>
          ▶ Run batch
        </button>
      )}
      <span className="settings-anchor">
        <button
          className={missing ? "error" : ""}
          onClick={() => setSettingsOpen(true)}
          title={[capsError, ffprobeError].filter(Boolean).join("\n") || caps?.version || "Settings"}
        >
          ⚙
        </button>
        {missing && !settingsOpen && dismissed !== missing && (
          <div className="missing-tools" role="alert">
            <button className="close" onClick={() => setDismissed(missing)} title="Hide" aria-label="Hide">×</button>
            <b>{missing} not found.</b>
            <span>Files can't be read and nothing can run. Install ffmpeg and set the full paths to ffmpeg and ffprobe in Settings.</span>
            <button className="primary" onClick={() => setSettingsOpen(true)}>Set paths in Settings</button>
          </div>
        )}
        {showUpdate && updates.update && (
          <div className="update-notice" role="status">
            {updates.status !== "installing" && (
              <button className="close" onClick={() => useUpdates.setState({ dismissed: updates.update?.version })} title="Hide" aria-label="Hide">×</button>
            )}
            <b>ffmpegnodes {updates.update.version} is available.</b>
            <UpdateActions />
          </div>
        )}
        {showStar && (
          <div className="update-notice" role="status">
            <button className="close" onClick={() => answerStarPrompt(false)} title="Hide" aria-label="Hide">×</button>
            <b>Enjoying ffmpegnodes?</b>
            <span>A star on GitHub helps others find it.</span>
            <button
              className="primary"
              onClick={() => {
                answerStarPrompt(true);
                void ipc.openExternal(REPO_URL);
              }}
            >
              ★ Star on GitHub
            </button>
          </div>
        )}
      </span>
      {settingsOpen && <SettingsDialog onClose={() => setSettingsOpen(false)} />}
      {gpuOpen && <GpuDialog onClose={() => setGpuOpen(false)} />}
      {askOpen && <AskAiDialog onClose={() => setAskOpen(false)} />}
      {importOpen && <ImportCommandDialog onClose={() => setImportOpen(false)} />}
      {wizardOpen && (
        <WizardDialog
          onClose={() => setWizardOpen(false)}
          onCreate={async (create) => {
            if (!(await confirmDiscard())) return;
            create();
            setWizardOpen(false);
          }}
        />
      )}
    </header>
  );
}

/** "ffmpeg", "ffprobe", "ffmpeg and ffprobe" or undefined when both start. */
function missingTools(capsError?: string, ffprobeError?: string): string | undefined {
  const names = [capsError && "ffmpeg", ffprobeError && "ffprobe"].filter(Boolean);
  return names.length ? names.join(" and ") : undefined;
}

function SettingsDialog({ onClose }: { onClose: () => void }) {
  const settings = useGraph((s) => s.settings);
  const setSettings = useGraph((s) => s.setSettings);
  const setZoomStep = useGraph((s) => s.setZoomStep);
  const zoomStep = settings.zoomStep ?? DEFAULT_ZOOM_STEP;
  const caps = useGraph((s) => s.caps);
  const capsError = useGraph((s) => s.capsError);
  const ffprobeError = useGraph((s) => s.ffprobeError);
  const [ffmpegPath, setFfmpeg] = useState(settings.ffmpegPath);
  const [ffprobePath, setFfprobe] = useState(settings.ffprobePath);
  const [parallel, setParallel] = useState(String(settings.batchParallel ?? 1));
  const [gpuLanes, setGpuLanes] = useState(settings.batchGpuLanes !== false);
  const [aiOpen, setAiOpen] = useState(false);
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h3>Settings</h3>
        <label className="field">
          <span className="field-label">ffmpeg</span>
          <input type="text" value={ffmpegPath} onChange={(e) => setFfmpeg(e.target.value)} placeholder="ffmpeg (from PATH)" />
        </label>
        <label className="field">
          <span className="field-label">ffprobe</span>
          <input type="text" value={ffprobePath} onChange={(e) => setFfprobe(e.target.value)} placeholder="ffprobe (from PATH)" />
        </label>
        <label className="field">
          <span className="field-label">Zoom speed</span>
          <span className="zoom-speed">
            <span className="muted small">Fine</span>
            <input
              type="range"
              min={ZOOM_STEP_RANGE.min}
              max={ZOOM_STEP_RANGE.max}
              step={1}
              value={zoomStep}
              onChange={(e) => setZoomStep(Number(e.target.value))}
              title="Zoom per mouse-wheel notch"
            />
            <span className="muted small">Coarse</span>
            <span className="zoom-speed-value">{zoomStep}% per notch</span>
          </span>
        </label>
        <div className="settings-group">
          <span className="field-label">Batch</span>
          <label className="field inline">
            <span>Files at the same time</span>
            <input type="number" min={1} max={8} value={parallel} onChange={(e) => setParallel(e.target.value)} title="Per GPU when the batch is spread over GPUs" />
          </label>
          <label className="field inline" title="A graph that runs on one NVIDIA GPU runs on every GPU, each taking the next file">
            <input type="checkbox" checked={gpuLanes} onChange={(e) => setGpuLanes(e.target.checked)} />
            <span>Spread over all NVIDIA GPUs</span>
          </label>
        </div>
        <div className="settings-group">
          <span className="field-label">Ask AI</span>
          <div className="row">
            <span className="small">{aiReady(settings.ai) ? `${aiProvider(settings.ai.provider).label} · ${settings.ai.model}` : "Not set up"}</span>
            <span className="spacer" />
            <button className="small" onClick={() => setAiOpen(true)}>Set up…</button>
          </div>
        </div>
        {aiOpen && <AiSetupDialog onClose={() => setAiOpen(false)} />}
        <p className={capsError ? "error-text" : "muted small"}>
          {capsError ?? (caps ? `${caps.version} — ${caps.encoders.length} encoders, ${caps.muxers.length} muxers, ${caps.filters.length} filters` : "checking…")}
        </p>
        {ffprobeError && <p className="error-text">{ffprobeError}</p>}
        <UpdateSection />
        {!ipc.isTauri() && <p className="muted small">Browser mode: ffmpeg is mocked. Run inside Tauri (pnpm tauri dev) for real probing and encoding.</p>}
        <p className="muted small">Not affiliated with or endorsed by the FFmpeg project. FFmpeg is a trademark of Fabrice Bellard.</p>
        <div className="row end">
          <button onClick={onClose}>Close</button>
          <button
            className="primary"
            onClick={() => {
              const n = Math.round(Number(parallel));
              setSettings({
                ...useGraph.getState().settings,
                ffmpegPath,
                ffprobePath,
                batchParallel: Number.isFinite(n) && n >= 1 ? Math.min(8, n) : 1,
                batchGpuLanes: gpuLanes,
              });
              onClose();
            }}
          >
            Save
          </button>
        </div>
      </div>
    </div>
  );
}

/** Version line and "Check for updates" in Settings. */
function UpdateSection() {
  const { status, current, update } = useUpdates();
  return (
    <div className="update-section">
      <div className="row">
        <span className="muted small">ffmpegnodes {current ?? ""}</span>
        <span className="small">
          {status === "checking" ? "Checking…" : status === "latest" ? "Up to date" : update ? `${update.version} is available` : ""}
        </span>
        <span className="spacer" />
        <button className="small" onClick={() => void checkUpdates()} disabled={status === "checking" || status === "installing"}>
          Check for updates
        </button>
      </div>
      <div className="row">
        <span className="muted small">Like it? A star on GitHub helps others find it.</span>
        <span className="spacer" />
        <button className="small" onClick={() => void ipc.openExternal(REPO_URL)}>
          ★ Star on GitHub
        </button>
      </div>
      {(update || status === "error") && <UpdateActions />}
    </div>
  );
}

/** "Update and restart", the download progress, or the error with a link to the release page. */
function UpdateActions() {
  const { status, update, progress, error } = useUpdates();
  if (status === "installing")
    return (
      <div className="update-progress" title="Downloading">
        <span className="fill" style={{ width: `${Math.round((progress ?? 0) * 100)}%` }} />
        <span>{progress === undefined ? "Downloading…" : progress >= 1 ? "Installing…" : `Downloading ${Math.round(progress * 100)}%`}</span>
      </div>
    );
  return (
    <>
      {status === "error" && error && <span className="error-text">{error}</span>}
      <span className="row">
        {update && (
          <button className="primary" onClick={() => void installUpdate()}>
            Update and restart
          </button>
        )}
        {status === "error" && <button onClick={() => void ipc.openExternal(RELEASES_URL)}>Download from GitHub</button>}
      </span>
    </>
  );
}
