---
paths:
  - "src/model/arrange*.ts"
  - "src/ui/canvasMeasure.ts"
---

# Arrange (auto-layout)

- **Arrange** (toolbar): `arrange(g, measure)` in `src/model/arrange.ts` returns new positions for every node; the store's `arrangeNodes` applies them as one undo step and re-fits the view. Data and wires are never touched.
  - Columns: Inputs, selectors, filters (pushed right towards what they feed), parameters, all encoders in one column, HDR10+, Outputs in the last one. A new node kind needs a look at `columns`.
  - Previews are not part of the columns: they sit above the node they show, like the P hotkey puts them.
  - Long wires hold a free lane through the columns they pass (a `Cell` without `node`). The canvas still draws one curve per wire, so a lane only makes room.
  - Rows: chains run straight from pad to pad, so real pad positions matter. `canvasMeasure` reads them and the node sizes from React Flow; without them (tests) estimates are used.
  - Arranging twice must give the same result: inside a connected part nothing may depend on current positions. Only the order of unconnected parts and loose nodes does.
- The wizard and "Paste command…" place their nodes with their own code (`LAYOUT` in `src/wizard/build.ts`, `layout` in `src/import/build.ts`), before anything is drawn.
