---
paths:
  - "src/store/**"
  - "src/ui/undo.ts"
  - "src/ui/Canvas.tsx"
---

# Undo / redo

- **Undo / redo** (`src/store/history.ts`, store `history`, `src/ui/undo.ts`): snapshots of `nodes` / `edges`, at most `HISTORY_LIMIT` (100) per window, not saved. Selection is not part of them: a restore keeps the current one (`restoreNodes` also clears `probing` and a running black-bar detection).
  - Every store action that changes nodes or edges calls `record()` before it changes them. A new action must too. Store calls of one user action (in one microtask) make one step, so a delete's node and wire changes undo together. A node drag is one step, recorded when it starts; selection and dimension changes are none.
  - `updateData` records by default. Results of background work (probe, sequence scan, black-bar detection, filter help) and view state (folded pad groups) pass `{ history: false }`. A button that starts such work and should be undoable calls `recordStep()` first.
  - Text fields: `startUndo` tracks focus. While a text field (not checkbox / radio / select) has focus, `updateData` calls collect into one step that is recorded on blur (`beginFieldEdit` / `endFieldEdit`). Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y are left to the browser in text fields and are ignored while a modal is open.
  - `setGraph` (New, Open, Wizard) is a step and starts a new `doc`; undo across it brings back that document's `projectPath` (`history.paths`) and re-fits the view. Restoring the autosave passes `{ history: false }`, and `initApp` clears the history after the starter graph.
