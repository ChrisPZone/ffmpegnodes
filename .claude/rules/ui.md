---
paths:
  - "src/**/*.tsx"
  - "src/styles.css"
---

# UI conventions

- **UI text:** short and plain. Media colours are video yellow, audio red, subtitle blue. Lists that name a stream's media show `MediaBadge` (`src/nodes/ui/MediaBadge.tsx`: a V / A / S / D / T octagon from `corner-shape: bevel`, with a `clip-path` fallback for WebKit), not the word. Parameter pads and wires use darker shades of those (`--params-*` tokens in `src/styles.css`, derived from `--media-*` with relative colours). The GPU API colours `--cuda` / `--vulkan` are brand colours; their `-text`, `-bg` and `-border` tokens derive from them the same way.
- **Changed settings in the Inspector:** a field whose value differs from the default gets a bold label in `--changed` (`Field`'s `changed`; `ParamField` works it out with `isParamChanged`, which compares as text). Give every `Section` holding settings `changed` when any of them is changed: it highlights the title and opens the panel. Secondary panels (Advanced, Extra options …) are `collapsed` otherwise. A panel picks its open state when its node is selected (`NodeInspector` is keyed by node id), opens when a change appears, and never closes by itself.
- **CSS** (`src/styles.css`): native CSS nesting, always written with `&` (`& .x`, `&.on`, `&:hover`), at most two levels. Declarations come before nested rules. Vite (Lightning CSS) flattens it in production builds; `pnpm dev` serves it as written.
