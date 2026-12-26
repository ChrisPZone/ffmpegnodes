---
paths:
  - "src/model/hw.ts"
  - "src/model/format.ts"
  - "src/model/devices*.ts"
  - "src/nodes/defs/generic*.ts"
  - "src/nodes/defs/encoders*.ts"
  - "src/nodes/ui/ApiBadge.tsx"
  - "src/serializer/index.ts"
  - "src/serializer/filtergraph.ts"
  - "src/validation/negotiate.ts"
  - "src/batch/gpu.ts"
---

# GPU memory: CUDA and Vulkan

- **GPU memory: CUDA and Vulkan** (`src/model/hw.ts`, `HwApi` in `src/model/format.ts`): an Input with `-hwaccel cuda` or `vulkan` keeps its decoded video on the GPU (`-hwaccel_output_format <api>`, `gpuResidency`) when every node it feeds directly takes that API's frames: GPU filters with that `FilterDef.gpu`, nvenc (CUDA, without a pixel format), Vulkan encoders (`*_vulkan`).
  - `transferInto` gives `{ download?, upload? }` per wire: a download in front of a CPU node, an upload in front of a GPU filter or a Vulkan encoder (which take nothing else), both between CUDA and Vulkan. `hwmap` between them fails on Windows, so frames go through system memory; nvenc never gets Vulkan frames.
  - Uploads: `hwupload_cuda[=device=N]`, or `hwupload` with one Vulkan device for the command (`-init_hw_device vulkan=vk[:N] -filter_hw_device vk`, only when something is uploaded; N from the first Vulkan Input with a device, `vulkanUploadDevice`). Vulkan filters on decoded frames use the frames' device. The upload format comes from `uploadFormat` (`cudaUploadFormat` / `vulkanUploadFormat`: Vulkan can't hold rgb24, packed 4:2:2, yuvj …). An upload into a later input of a multi-input Vulkan filter takes the first input's format ("Mismatching sw formats"). Decoders hand out `surfaceFormat` (nv12, p010le …), also when the frames are copied to system memory.
  - Every `*_vulkan` and `*_cuda` / `*_npp` filter of the build is a generic node with `gpu` from its name (`filterHwApi` in `src/nodes/defs/generic.ts`); it keeps its first input's pixel format (`GPU_OUTPUT_FORMAT` for exceptions: chromakey_cuda gives yuva420p). GPU sources (`color_vulkan`) and `hwupload*` / `hwdownload` / `hwmap` are not offered. Curated: Scale (Vulkan), Frame interpolation (`fruc_vulkan`), Denoise NLM (`nlmeans_vulkan`). Other hardware filters (`_qsv`, `_vaapi` …) stay hidden.
  - Uploads into a generic CUDA filter use what NVDEC would hand out (`filterUploadFormat`: nv12, p010le …): `bilateral_cuda` crashes on uploaded yuv420p and rejects p010le, `overlay_cuda` needs the same format on both inputs (`firstInputFormat` in the serializer, like `overlay_vulkan`).
  - Palette: curated GPU filters are in the categories `CUDA` and `Vulkan` ("GPU · CUDA (NVIDIA)", "GPU · Vulkan"); the label drops "(CUDA)" / "(Vulkan)" and an `ApiBadge` (`src/nodes/ui/ApiBadge.tsx`) shows the API on palette rows, generic GPU filters under "All ffmpeg filters" and filter node headers. Colours: `--cuda*` and `--vulkan*` (brand green and red), also used by the job popup's device chips. The encoder picker groups its presets into CPU, NVIDIA NVENC and Vulkan (`ENCODER_GROUPS` in `src/inspector/Inspector.tsx`); the options keep their full names.
  - Vulkan encoders take no `-pix_fmt`: their pixel format is applied at the upload, and is ignored with a warning when the frames already are Vulkan frames.
  - Curated presets for `h264_vulkan` / `hevc_vulkan` / `av1_vulkan` (`vulkanParams` in `src/nodes/defs/encoders.ts`): UI-only `vk_rc` (cqp / vbr / cbr → `-rc_mode`), QP, bitrate, quality level, GOP, tune, content, profile, tier, level, pixel format (nv12 / p010le; H.264 is 8-bit only, an error otherwise). Checked on NVIDIA: without rate control they write huge files (so the default is constant QP), `rc_mode driver` fails, the valid quality levels depend on the GPU, `-bf` and tune change nothing, `av1_vulkan` needs an RTX 40. Their options are not in FFmpeg's docs (`doc: false`). The Recode wizard's GPU mode offers nvenc only.
  - Vulkan numbers GPUs in its own order (here Vulkan 0 = RTX 3060 Ti, CUDA 0 = RTX 4070 Ti). The store's `vulkanGpus` come from Rust `list_vulkan_gpus` (`-v verbose -init_hw_device vulkan`); `GpuSelect vulkan` lists them. Devices report `{ kind: "vulkan", index }`. Batch GPU lanes are off for graphs that use Vulkan (`canMoveGpu`).
  - The importer drops `-hwaccel_output_format`, `-init_hw_device` / `-filter_hw_device` (a named device in `-hwaccel_device` becomes its index), `hwupload*` / `hwdownload` and the `format` right before an upload or after a download.
