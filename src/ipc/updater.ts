// In-app updates (tauri-plugin-updater). The app reads latest.json from the newest published
// GitHub release (plugins.updater in src-tauri/tauri.conf.json), downloads the signed package
// for this platform, installs it and restarts. In the browser preview, `?mockupdate` in the
// URL offers a fake update so the UI can be checked.
import { getVersion } from "@tauri-apps/api/app";
import { relaunch } from "@tauri-apps/plugin-process";
import { check } from "@tauri-apps/plugin-updater";
import { isTauri } from "./ffmpeg";

export const RELEASES_URL = "https://github.com/ChrisPZone/ffmpegnodes/releases/latest";

export interface AvailableUpdate {
  version: string;
  notes?: string;
  /** Downloads and installs, then restarts the app. `progress` is 0..1, or undefined when the size is unknown. */
  install: (onProgress: (progress: number | undefined) => void) => Promise<void>;
}

export async function appVersion(): Promise<string> {
  if (!isTauri()) return "browser";
  return getVersion();
}

/** The newer release, or null when this is the latest version. Throws when the check fails. */
export async function checkForUpdate(): Promise<AvailableUpdate | null> {
  if (!isTauri()) return mockUpdate();
  const update = await check();
  if (!update) return null;
  return {
    version: update.version,
    notes: update.body,
    install: async (onProgress) => {
      let total: number | undefined;
      let done = 0;
      await update.downloadAndInstall((e) => {
        if (e.event === "Started") total = e.data.contentLength || undefined;
        else if (e.event === "Progress") {
          done += e.data.chunkLength;
          onProgress(total ? Math.min(1, done / total) : undefined);
        } else onProgress(1);
      });
      // Windows exits during install; macOS and Linux need the restart
      await relaunch();
    },
  };
}

function mockUpdate(): AvailableUpdate | null {
  if (!/[?&]mockupdate\b/.test(location.search)) return null;
  return {
    version: "99.0.0",
    notes: "Browser mode: fake update.",
    install: async (onProgress) => {
      for (let i = 1; i <= 10; i++) {
        await new Promise((r) => setTimeout(r, 150));
        onProgress(i / 10);
      }
      location.reload();
    },
  };
}
