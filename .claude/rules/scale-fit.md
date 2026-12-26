---
paths:
  - "src/nodes/defs/scaleFit*.ts"
  - "src/nodes/defs/filters.ts"
  - "src/import/filters.ts"
---

# Scale Fit mode

- **Scale Fit mode** (`src/nodes/defs/scaleFit.ts`): the UI-only `mode` param of Scale, Scale (CUDA) and Scale (Vulkan); `fit` hides `w` / `h` and shows `long`, `short` ("" = same as `long`), `upscale` and `divisible`, plus `reset_sar` on scale / scale_cuda.
  - `scaleBuild` in `filters.ts` writes the options: `box` for scale / scale_cuda (`w=min(L,iw):h=min(L,ih):force_original_aspect_ratio=decrease:force_divisible_by=n`), `expr` for scale_vulkan, which has neither option: the same calculation written out per side, `min(round(…/n),trunc(box/n))*n`. Never `-n` there: it rounds up past the limit and the source.
  - With `reset_sar` the box and the orientation use the displayed width `round(iw*sar)`; without the `round`, 720×64/45 can become 1023.
  - `fitSize` follows ffmpeg's `ff_scale_eval_dimensions` / `ff_scale_adjust_dimensions` rounding, so `transform` gives the exact size (all three filters give the same one). `src/nodes/defs/scaleFit.e2e.test.ts` checks it against ffmpeg for all three filters.
  - The importer tries the Fit mode first for these filters (`fitFilter` in `src/import/filters.ts`: limits from the numbers in the w / h expressions, kept only when the text round-trips).
  - `VideoFormat.sar` is the pixel aspect from the probe, unset for square or unknown. Scale and Scale (CUDA) keep the display aspect by changing it, Scale (Vulkan) passes it on unchanged, transpose inverts it, Set aspect ratio sets it.
