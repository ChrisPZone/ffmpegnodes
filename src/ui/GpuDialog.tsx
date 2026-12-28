import { useEffect, useMemo, useState } from "react";
import { newId, useGraph } from "../store/graph";
import { convertToGpu, type GpuChange } from "../gpu/convert";
import type { HwApi } from "../model/format";
import { ApiBadge } from "../nodes/ui/ApiBadge";
import { useDerived } from "./derived";

const LEVELS: Record<GpuChange["level"], string> = { same: "same result", approx: "approximate", stay: "stays" };

/** "Switch to GPU…": shows what every node becomes on CUDA or Vulkan, then changes the graph in one undo step. */
export function GpuDialog({ onClose }: { onClose: () => void }) {
  const { graph } = useDerived();
  const caps = useGraph((s) => s.caps);
  const { gpus, gpusState, vulkanGpus, vulkanGpusState } = useGraph();
  const [picked, setPicked] = useState<HwApi>();
  useEffect(() => {
    void useGraph.getState().loadGpus();
    void useGraph.getState().loadVulkanGpus();
  }, []);

  // CUDA when there is an NVIDIA GPU, it has the closer encoder settings
  const api: HwApi = picked ?? (gpusState === "error" && vulkanGpus?.length ? "vulkan" : "cuda");
  const state = api === "cuda" ? gpusState : vulkanGpusState;
  const missing = state === "error" || (state === "ok" && !(api === "cuda" ? gpus : vulkanGpus)?.length);
  const result = useMemo(() => convertToGpu(graph, api, { caps, gpus, vulkanGpus, newId }), [graph, api, caps, gpus, vulkanGpus]);

  const apply = () => {
    const st = useGraph.getState();
    st.replaceGraph(result.graph);
    st.showToast(`Switched ${result.changed} node${result.changed === 1 ? "" : "s"} to ${api === "cuda" ? "CUDA" : "Vulkan"}. Undo brings the old graph back.`);
    onClose();
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal gpu-switch" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Switch to GPU">
        <h3>Switch to GPU</h3>
        <div className="gpu-apis" role="radiogroup" aria-label="GPU API">
          {(["cuda", "vulkan"] as const).map((a) => (
            <label key={a} className={a === api ? "on" : ""}>
              <input type="radio" name="gpu-api" checked={a === api} onChange={() => setPicked(a)} />
              <ApiBadge api={a} />
              <span className="muted small">{a === "cuda" ? "NVIDIA, NVENC encoders" : "NVIDIA, AMD, Intel"}</span>
            </label>
          ))}
        </div>
        {missing && <p className="error-text">{api === "cuda" ? "No NVIDIA GPU found that ffmpeg can use." : "No Vulkan GPU found that ffmpeg can use."}</p>}
        {result.changes.length ? (
          <ul className="change-list">
            {result.changes.map((c) => (
              <li key={c.nodeId}>
                <span className={`level ${c.level}`}>{LEVELS[c.level]}</span>
                <span>
                  <b>{c.title}</b>
                  {c.detail && <span className="detail"> {c.detail}</span>}
                </span>
                <span className="note">{c.text}</span>
                {c.notes.map((n, i) => (
                  <span key={i} className="note muted small">{n}</span>
                ))}
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">Nothing to switch: this graph has no video that is decoded, filtered or encoded on the CPU.</p>
        )}
        <div className="row end">
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!result.changed || missing} onClick={apply}>
            {result.changed ? `Switch ${result.changed} node${result.changed === 1 ? "" : "s"}` : "Switch"}
          </button>
        </div>
      </div>
    </div>
  );
}
