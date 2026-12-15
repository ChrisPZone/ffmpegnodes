// Batch GPU lanes: a graph that runs on one NVIDIA GPU can be moved to another, so a batch can
// keep every GPU busy (one lane per GPU, each taking the next file from a shared queue).
import { isGpuEncoder } from "../model/hw";
import { jobDevices, usesVulkan } from "../model/devices";
import type { SerializeResult } from "../serializer";
import { serialize } from "../serializer";
import type { EncoderParamsNodeData, Graph, InputNodeData } from "../model/types";

/**
 * True when the graph uses NVIDIA GPUs, all of them the same one (or "auto"). Graphs that already
 * split their work over several GPUs are left as drawn, and so are graphs that use Vulkan
 * (numbered in another order than CUDA, so it can't follow the lane's GPU).
 */
export function canMoveGpu(graph: Graph, ser: SerializeResult): boolean {
  const d = jobDevices(graph, ser);
  if (usesVulkan(d)) return false;
  const gpus = [...d.decode, ...d.filters, ...d.encode].filter((x) => x.kind === "gpu").map((x) => (x.kind === "gpu" ? x.index || "0" : ""));
  return gpus.length > 0 && new Set(gpus).size === 1;
}

/** The graph with every CUDA decode, upload and nvenc encode on GPU `gpu`. */
export function moveToGpu(graph: Graph, gpu: number): Graph {
  const dev = String(gpu);
  return {
    ...graph,
    nodes: graph.nodes.map((n) => {
      if (n.data.kind === "input") {
        const d = n.data as InputNodeData;
        if (d.options.hwaccel.trim() === "cuda") return { ...n, data: { ...d, options: { ...d.options, hwaccel_device: dev } } };
        return { ...n, data: { ...d, uploadGpu: dev } };
      }
      if (n.data.kind === "encparams" && isGpuEncoder((n.data as EncoderParamsNodeData).codec)) {
        const d = n.data as EncoderParamsNodeData;
        return { ...n, data: { ...d, params: { ...d.params, gpu: dev } } };
      }
      return n;
    }),
  };
}

/** `moveToGpu` plus the command for it. */
export function onGpu(graph: Graph, gpu: number): { graph: Graph; ser: SerializeResult } {
  const g = moveToGpu(graph, gpu);
  return { graph: g, ser: serialize(g) };
}
