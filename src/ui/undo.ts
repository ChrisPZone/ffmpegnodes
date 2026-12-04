import { useGraph } from "../store/graph";

/** Fields whose typing collects into one undo step, recorded when they lose focus. */
export function isTextField(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (el.isContentEditable || el instanceof HTMLTextAreaElement) return true;
  if (!(el instanceof HTMLInputElement)) return false;
  return !["checkbox", "radio", "button", "submit", "reset", "file", "color", "image"].includes(el.type);
}

/** Text fields keep the browser's own undo of their text; sliders and other inputs don't have one. */
const ownsUndo = (el: EventTarget | null) => isTextField(el) && !(el instanceof HTMLInputElement && el.type === "range");

/** "undo" / "redo" for Ctrl+Z, Ctrl+Shift+Z and Ctrl+Y (Cmd on macOS), else undefined. */
export function undoKey(e: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">): "undo" | "redo" | undefined {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return undefined;
  const k = e.key.toLowerCase();
  if (k === "z") return e.shiftKey ? "redo" : "undo";
  if (k === "y" && !e.shiftKey) return "redo";
  return undefined;
}

/**
 * Field edits and the undo shortcuts for this window. A text field's changes become one step when
 * it loses focus (React's onBlur commits run first: they bubble to the root before the document).
 */
export function startUndo() {
  const onFocusIn = (e: FocusEvent) => isTextField(e.target) && useGraph.getState().beginFieldEdit();
  const onFocusOut = (e: FocusEvent) => isTextField(e.target) && useGraph.getState().endFieldEdit();
  const onKey = (e: KeyboardEvent) => {
    const k = undoKey(e);
    if (!k || ownsUndo(e.target) || document.querySelector(".modal-backdrop")) return;
    e.preventDefault();
    if (k === "undo") useGraph.getState().undo();
    else useGraph.getState().redo();
  };
  document.addEventListener("focusin", onFocusIn);
  document.addEventListener("focusout", onFocusOut);
  window.addEventListener("keydown", onKey);
  return () => {
    document.removeEventListener("focusin", onFocusIn);
    document.removeEventListener("focusout", onFocusOut);
    window.removeEventListener("keydown", onKey);
  };
}
