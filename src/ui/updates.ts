// In-app update state: one quiet check when the main window starts, and the "Check for
// updates" button in Settings. Each window has its own state.
import { create } from "zustand";
import * as ipc from "../ipc/ffmpeg";
import { appVersion, checkForUpdate, type AvailableUpdate } from "../ipc/updater";
import { autosaveStore, useGraph } from "../store/graph";

export interface UpdateState {
  status: "idle" | "checking" | "latest" | "available" | "installing" | "error";
  current?: string;
  update?: AvailableUpdate;
  /** 0..1 while installing; undefined when the size is unknown. */
  progress?: number;
  error?: string;
  /** The notice next to ⚙ was closed for this version. */
  dismissed?: string;
}

export const useUpdates = create<UpdateState>(() => ({ status: "idle" }));

/** Checks for a newer release. A quiet check keeps errors out of the UI. */
export async function checkUpdates(quiet = false): Promise<void> {
  const s = useUpdates.getState();
  if (s.status === "checking" || s.status === "installing") return;
  useUpdates.setState({ status: "checking", error: undefined });
  try {
    const [current, update] = await Promise.all([s.current ?? appVersion(), checkForUpdate()]);
    useUpdates.setState({ current, update: update ?? undefined, status: update ? "available" : "latest" });
  } catch (e) {
    useUpdates.setState(quiet ? { status: "idle" } : { status: "error", error: String(e) });
  }
}

export async function installUpdate(): Promise<void> {
  const { update, status } = useUpdates.getState();
  if (!update || status === "installing") return;
  const running = useGraph.getState().jobs.filter((j) => j.running).length;
  if (running) {
    const ok = await ipc.confirmDialog(`${running === 1 ? "A job is" : `${running} jobs are`} still running. Updating stops ${running === 1 ? "it" : "them"}.`, {
      title: "Update ffmpegnodes",
      okLabel: "Update",
      cancelLabel: "Cancel",
    });
    if (!ok) return;
  }
  useUpdates.setState({ status: "installing", progress: 0, error: undefined });
  try {
    await update.install((progress) => useUpdates.setState({ progress }));
  } catch (e) {
    useUpdates.setState({ status: "error", error: String(e) });
  }
}

/** Quiet check at startup, in the main window only (not in windows from "New window"). */
export function startUpdateCheck(): void {
  if (autosaveStore(location.search) !== "local") return;
  void appVersion().then((current) => useUpdates.setState({ current }));
  void checkUpdates(true);
}
