import { ReactFlowProvider } from "@xyflow/react";
import { Inspector } from "./inspector/Inspector";
import { newEncoderData, newEncoderParamsData, newInputData, newMuxerData, PARAMS_PAD } from "./nodes/defs";
import { restoreAutosave, startAutosave, useGraph } from "./store/graph";
import { BottomDock } from "./ui/BottomDock";
import { Canvas } from "./ui/Canvas";
import { DerivedProvider } from "./ui/derived";
import { JobPanels } from "./ui/JobPanels";
import { BatchPanels } from "./ui/BatchPanel";
import { installCloseGuard } from "./ui/run";
import { startPreviews } from "./ui/previews";
import { PreviewDialogHost } from "./ui/PreviewDialog";
import { Palette } from "./ui/palette";
import { Toolbar } from "./ui/Toolbar";
import { startUpdateCheck } from "./ui/updates";
import { startUndo } from "./ui/undo";
import { emptyHistory } from "./store/history";

/** Runs once before the first render so React Flow's fitView sees the nodes. */
export function initApp() {
  if (!restoreAutosave()) starterGraph();
  // the starting graph is not an undo step
  useGraph.setState({ history: emptyHistory() });
  void useGraph.getState().loadCaps();
  startAutosave();
  startPreviews();
  startUndo();
  installCloseGuard();
  startUpdateCheck();
}

function starterGraph() {
  const { addNode, onConnect, select } = useGraph.getState();
  addNode(newInputData(), { x: 0, y: 140 });
  const encoders: string[] = [];
  for (const [media, y] of [["video", 0], ["audio", 260]] as const) {
    const p = addNode(newEncoderParamsData(media), { x: 300, y: y - 120 });
    const e = addNode(newEncoderData(media), { x: 580, y }, { withParams: false });
    onConnect({ source: p, sourceHandle: PARAMS_PAD, target: e, targetHandle: PARAMS_PAD });
    encoders.push(e);
  }
  const mux = addNode(newMuxerData(), { x: 880, y: 120 });
  // video, then audio into the Output's spare slot (a new spare appears after each wire)
  for (const e of encoders) {
    const m = useGraph.getState().nodes.find((n) => n.id === mux)?.data;
    if (m?.kind !== "muxer") break;
    onConnect({ source: e, sourceHandle: "out", target: mux, targetHandle: m.slots[m.slots.length - 1].id });
  }
  select(undefined);
}

export function App() {
  const toast = useGraph((s) => s.toast);
  return (
    <ReactFlowProvider>
      <DerivedProvider>
        <div className="app">
          <Toolbar />
          <div className="main">
            <Palette />
            <div className="center">
              <Canvas />
              <BottomDock />
            </div>
            <Inspector />
          </div>
          <JobPanels />
          <BatchPanels />
          <PreviewDialogHost />
          {toast && <div className="toast">{toast}</div>}
        </div>
      </DerivedProvider>
    </ReactFlowProvider>
  );
}
