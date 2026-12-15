// The GPU API a filter runs on, as a small coloured tag (palette rows, node headers).
import type { HwApi } from "../../model/format";

export const API_NAMES: Record<HwApi, string> = { cuda: "CUDA", vulkan: "Vulkan" };

/** "Scale (CUDA)" → "Scale": the badge says it. */
export const withoutApiSuffix = (label: string) => label.replace(/\s*\((CUDA|Vulkan)\)$/, "");

export function ApiBadge({ api }: { api: HwApi }) {
  return (
    <span className={`api-badge ${api}`} title={api === "cuda" ? "Runs on an NVIDIA GPU (CUDA)" : "Runs on the GPU (Vulkan)"}>
      {API_NAMES[api]}
    </span>
  );
}
