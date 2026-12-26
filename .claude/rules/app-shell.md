---
paths:
  - "src/App.tsx"
  - "src/main.tsx"
  - "src/ipc/updater.ts"
  - "src/ipc/ffmpeg.ts"
  - "src/store/storage.ts"
  - "src/ui/updates.ts"
  - "src/ui/starPrompt*.ts"
  - "src/ui/Toolbar.tsx"
  - "src/ui/panelSizes*.ts"
  - "src/ui/Splitter.tsx"
  - "src/ui/wheelZoom*.ts"
  - "src/ui/Canvas.tsx"
  - "src-tauri/tauri.conf.json"
  - "src-tauri/capabilities/**"
---

# App shell: windows, updates, panels, zoom

- **In-app updates** (`tauri-plugin-updater` + `tauri-plugin-process`):
  - `src/ipc/updater.ts` wraps check, download/install and relaunch. In the browser preview, `?mockupdate` in the URL offers a fake update.
  - State is in `useUpdates` (`src/ui/updates.ts`), per window. Only the main window checks at start, quietly; Settings has "Check for updates". The notice next to ⚙ and the Settings section are in `Toolbar.tsx`.
  - Installing asks first when jobs are running. On errors (e.g. Linux .deb/.rpm, which the updater can't replace) the UI links to the GitHub release page.
- **Star on GitHub** (`src/ui/starPrompt.ts`): a link in Settings, and a notice next to ⚙ in the main window after `STAR_AFTER` (5) successful jobs on the running app version, counted across windows in localStorage (`finishedJobs`: `{ version, count }`, which starts from 0 on a new version). Star sets `starPrompt` to `"starred"` and it never shows again; × sets it to the version, so it comes back on the next release. It waits while the update or "not found" notice shows. In the browser preview, `?mockstar` shows it at once.
- **Panel sizes** (`src/ui/panelSizes.ts`, `src/ui/Splitter.tsx`): the palette, Inspector and bottom dock are resized by `Splitter` handles placed between them in `App.tsx` (drag, arrow keys, double-click or Home resets). The sizes are CSS variables on `.app` (`--palette-w`, `--inspector-w`, `--dock-h`); a drag stops where the canvas would get smaller than `MIN_CANVAS`. They are stored in localStorage (`panelSizes`), shared by all windows (a `storage` listener follows other windows), and are not undo steps.
- **Canvas wheel zoom** is the app's own, not React Flow's (`zoomOnScroll` is off).
  - The math is in `src/ui/wheelZoom.ts` and the handler is in `Canvas.tsx`.
  - The step per notch is `settings.zoomStep`. Change it with `setZoomStep`, because `setSettings` also reloads ffmpeg capabilities.
- **Windows:** "New window" (`openNewWindow`, `src/ipc/ffmpeg.ts`) opens a Tauri window labelled `win-*`, which the capability file must list.
  - Every window sets `dragDropEnabled: false` (`tauri.conf.json` and `openNewWindow`). Otherwise the webview takes drag-and-drop for native file drops (WebView2 on Windows) and dragging from the palette onto the canvas does nothing.
  - Each window has its own store.
  - The main window autosaves to localStorage. Windows opened with `?window=new` autosave to their own sessionStorage (`autosaveStore` in `src/store/graph.ts`). Settings stay shared.
