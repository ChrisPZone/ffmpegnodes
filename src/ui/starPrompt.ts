// "Star on GitHub": a link in Settings, and a notice next to ⚙ once `STAR_AFTER` jobs have
// finished on this app version. Star ends it for good; × hides it until the next version,
// which counts its jobs from 0 again. The count and the answer are in localStorage, shared by
// all windows; the notice shows in the main window only. In the browser preview, `?mockstar`
// shows it at once.
import { create } from "zustand";
import { appVersion } from "../ipc/updater";
import { autosaveStore, useGraph } from "../store/graph";
import { readStored, storageKey } from "../store/storage";

export const REPO_URL = "https://github.com/ChrisPZone/ffmpegnodes";
/** Finished jobs on one version before the notice shows. */
export const STAR_AFTER = 5;

/** `{ version, count }`: successful jobs on that version. */
const COUNT_KEY = storageKey("finishedJobs");
/** "starred", or the version on which the notice was closed with ×. */
const ANSWER_KEY = storageKey("starPrompt");

export const useStarPrompt = create<{ show: boolean }>(() => ({ show: false }));

let version: string | undefined;

function write(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // storage full or blocked: the notice may show again, nothing else breaks
  }
}

/** Successful jobs on `version`; a count from another version is 0. */
export function finishedOn(stored: string | null, version: string): number {
  try {
    const c = JSON.parse(stored ?? "") as { version?: unknown; count?: unknown };
    return c.version === version && typeof c.count === "number" ? c.count : 0;
  } catch {
    return 0;
  }
}

/** True when the notice should show on `version`. */
export function shouldAskForStar(finished: number, answer: string | null, version: string): boolean {
  return answer !== "starred" && answer !== version && finished >= STAR_AFTER;
}

/** Star: never ask again. ×: not on this version. */
export function answerStarPrompt(starred: boolean): void {
  if (starred) write(ANSWER_KEY, "starred");
  else if (version) write(ANSWER_KEY, version);
  useStarPrompt.setState({ show: false });
}

/** Counts this window's successful jobs; shows the notice in the main window. */
export async function startStarPrompt(): Promise<void> {
  const main = autosaveStore(location.search) === "local";
  if (main && /[?&]mockstar\b/.test(location.search)) {
    useStarPrompt.setState({ show: true });
    return;
  }
  const v = (version = await appVersion());
  const check = () => {
    if (main && shouldAskForStar(finishedOn(readStored(COUNT_KEY), v), readStored(ANSWER_KEY), v)) useStarPrompt.setState({ show: true });
  };
  check();
  const counted = new Set(useGraph.getState().jobs.filter((j) => j.result === "success").map((j) => j.id));
  useGraph.subscribe((s, prev) => {
    if (s.jobs === prev.jobs) return;
    let added = 0;
    for (const j of s.jobs) {
      if (j.result === "success" && !counted.has(j.id)) {
        counted.add(j.id);
        added++;
      }
    }
    if (!added) return;
    write(COUNT_KEY, JSON.stringify({ version: v, count: finishedOn(readStored(COUNT_KEY), v) + added }));
    check();
  });
}
