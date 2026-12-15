import { create } from "zustand";
import { readStored, storageKey } from "../store/storage";

/** The resizable panels around the canvas: palette (left), inspector (right), bottom dock. */
export type Panel = "palette" | "inspector" | "dock";
export type PanelSizes = Record<Panel, number>;

export const DEFAULT_SIZES: PanelSizes = { palette: 220, inspector: 320, dock: 210 };
export const MIN_SIZES: PanelSizes = { palette: 160, inspector: 240, dock: 100 };
/** Space the canvas keeps when a panel is dragged as far as it goes. */
export const MIN_CANVAS = { width: 300, height: 150 };

const KEY = storageKey("panelSizes");

export function clampSize(panel: Panel, size: number, max: number): number {
  return Math.round(Math.max(MIN_SIZES[panel], Math.min(size, Math.max(max, MIN_SIZES[panel]))));
}

/** Stored sizes, with defaults for anything missing or broken. */
export function parseSizes(text: string | null): PanelSizes {
  const out = { ...DEFAULT_SIZES };
  try {
    const v = text ? JSON.parse(text) : null;
    if (v && typeof v === "object") {
      for (const p of Object.keys(out) as Panel[]) {
        const n = v[p];
        if (typeof n === "number" && Number.isFinite(n)) out[p] = Math.max(MIN_SIZES[p], Math.round(n));
      }
    }
  } catch {
    /* keep the defaults */
  }
  return out;
}

interface PanelSizeState {
  sizes: PanelSizes;
  setSize: (panel: Panel, size: number) => void;
}

/** Shared by all windows through localStorage; view state, so never part of undo. */
export const usePanelSizes = create<PanelSizeState>((set, get) => ({
  sizes: parseSizes(readStored(KEY)),
  setSize: (panel, size) => {
    if (get().sizes[panel] === size) return;
    const sizes = { ...get().sizes, [panel]: size };
    set({ sizes });
    try {
      localStorage.setItem(KEY, JSON.stringify(sizes));
    } catch {
      /* storage unavailable: sizes just aren't remembered */
    }
  },
}));

// another window changed the sizes
if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key === KEY) usePanelSizes.setState({ sizes: parseSizes(e.newValue) });
  });
}
