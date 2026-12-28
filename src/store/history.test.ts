import { beforeEach, describe, expect, it } from "vitest";
import type { Node } from "@xyflow/react";
import { newInputData, newMuxerData } from "../nodes/defs";
import type { InputNodeData, NodeData } from "../model/types";
import { useGraph } from "./graph";
import { emptyHistory, HISTORY_LIMIT, pushStep, restoreNodes, stepBack, stepForward, type Snapshot } from "./history";
import { undoKey } from "../ui/undo";

const snap = (doc: number, ...ids: string[]): Snapshot => ({ nodes: ids.map((id) => ({ id, position: { x: 0, y: 0 }, data: newInputData(id) })), edges: [], doc });
const ids = (s: Snapshot | undefined) => s?.nodes.map((n) => n.id).join(",");

describe("history stacks", () => {
  it("undoes and redoes in order, and a new step drops the redo list", () => {
    let h = pushStep(pushStep(emptyHistory(), snap(0)), snap(0, "a"));
    const back = stepBack(h, snap(0, "a", "b"))!;
    expect(ids(back.to)).toBe("a");
    const fwd = stepForward(back.history, back.to)!;
    expect(ids(fwd.to)).toBe("a,b");
    expect(stepForward(fwd.history, fwd.to)).toBeUndefined();
    h = pushStep(back.history, snap(0, "a"));
    expect(h.future).toEqual([]);
    expect(stepBack(emptyHistory(), snap(0))).toBeUndefined();
  });

  it(`keeps the newest ${HISTORY_LIMIT} steps`, () => {
    let h = emptyHistory();
    for (let i = 0; i < HISTORY_LIMIT + 5; i++) h = pushStep(h, snap(0, `n${i}`));
    expect(h.past).toHaveLength(HISTORY_LIMIT);
    expect(ids(h.past[0])).toBe("n5");
  });

  it("restores with the current selection and without running flags", () => {
    const n: Node<NodeData> = { id: "i", position: { x: 0, y: 0 }, selected: true, data: { ...newInputData("a.mkv"), probing: true } };
    const [r] = restoreNodes([n], new Set());
    expect(r.selected).toBe(false);
    expect((r.data as InputNodeData).probing).toBe(false);
    expect(restoreNodes([{ ...n, selected: false, data: newInputData("a.mkv") }], new Set())[0]).not.toBe(n);
  });
});

describe("store undo", () => {
  const st = () => useGraph.getState();
  const path = () => (st().nodes.find((n) => n.data.kind === "input")?.data as InputNodeData | undefined)?.path;
  /** Separate user actions (one action's store calls within a tick are merged). */
  const tick = () => new Promise<void>((r) => setTimeout(r));
  beforeEach(async () => {
    st().setGraph({ nodes: [], edges: [] }, undefined, { history: false });
    useGraph.setState({ history: emptyHistory() });
    await tick();
  });

  it("undoes and redoes adding and removing nodes", async () => {
    const id = st().addNode(newInputData("a.mkv"), { x: 0, y: 0 });
    await tick();
    st().removeNodes([id]);
    st().undo();
    expect(path()).toBe("a.mkv");
    st().undo();
    expect(st().nodes).toEqual([]);
    st().redo();
    st().redo();
    expect(st().nodes).toEqual([]);
  });

  it("merges the store calls of one action into one step", () => {
    st().addNode(newInputData("a.mkv"), { x: 0, y: 0 });
    st().addNode(newMuxerData("out.mkv"), { x: 300, y: 0 });
    expect(st().history.past).toHaveLength(1);
  });

  it("collects a text field's changes into one step when it loses focus", async () => {
    const id = st().addNode(newInputData("a.mkv"), { x: 0, y: 0 });
    await tick();
    st().beginFieldEdit();
    st().updateData(id, { path: "b" } as Partial<NodeData>);
    st().updateData(id, { path: "b.mkv" } as Partial<NodeData>);
    expect(st().history.past).toHaveLength(1);
    st().endFieldEdit();
    expect(st().history.past).toHaveLength(2);
    st().undo();
    expect(path()).toBe("a.mkv");
  });

  it("records nothing for a focused field that changed nothing", () => {
    st().beginFieldEdit();
    st().endFieldEdit();
    expect(st().history.past).toHaveLength(0);
  });

  it("undoes field typing before an action taken while the field has focus", async () => {
    const id = st().addNode(newInputData("a.mkv"), { x: 0, y: 0 });
    await tick();
    st().beginFieldEdit();
    st().updateData(id, { path: "b.mkv" } as Partial<NodeData>);
    st().addNode(newMuxerData("out.mkv"), { x: 300, y: 0 });
    st().endFieldEdit();
    st().undo();
    expect(st().nodes).toHaveLength(1);
    expect(path()).toBe("b.mkv");
    st().undo();
    expect(path()).toBe("a.mkv");
  });

  it("does not record results of background work", async () => {
    const id = st().addNode(newInputData("a.mkv"), { x: 0, y: 0 });
    await tick();
    st().updateData(id, { probing: true } as Partial<NodeData>, { history: false });
    expect(st().history.past).toHaveLength(1);
  });

  it("goes back across New / Open with that document's project path", async () => {
    st().setGraph({ nodes: [{ id: "i", position: { x: 0, y: 0 }, data: newInputData("a.mkv") }], edges: [] }, "a.json");
    await tick();
    useGraph.setState({ projectPath: "saved-as.json" });
    const fit = st().fitNonce;
    st().setGraph({ nodes: [], edges: [] });
    expect(st().projectPath).toBeUndefined();
    st().undo();
    expect(path()).toBe("a.mkv");
    expect(st().projectPath).toBe("saved-as.json");
    expect(st().fitNonce).toBe(fit + 2);
    st().redo();
    expect(st().nodes).toEqual([]);
    expect(st().projectPath).toBeUndefined();
  });

  it("arranges as one step, and records nothing when all is in place", async () => {
    const id = st().addNode(newInputData("a.mkv"), { x: 40, y: 500 });
    st().addNode(newMuxerData("out.mkv"), { x: 0, y: 0 });
    await tick();
    st().arrangeNodes();
    expect(st().history.past).toHaveLength(2);
    await tick();
    st().arrangeNodes();
    expect(st().history.past).toHaveLength(2);
    st().undo();
    expect(st().nodes.find((n) => n.id === id)?.position).toEqual({ x: 40, y: 500 });
  });

  it("keeps the selection out of the history", async () => {
    const id = st().addNode(newInputData("a.mkv"), { x: 0, y: 0 });
    await tick();
    st().select(undefined);
    expect(st().history.past).toHaveLength(1);
    st().updateData(id, { path: "b.mkv" } as Partial<NodeData>);
    st().select(id);
    st().undo();
    expect(st().nodes[0].selected).toBe(true);
    expect(st().selectedId).toBe(id);
  });
});

describe("undo shortcuts", () => {
  const k = (key: string, mods: { ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean; altKey?: boolean } = {}) =>
    undoKey({ key, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...mods });
  it("maps Ctrl/Cmd+Z, Ctrl+Shift+Z and Ctrl+Y", () => {
    expect(k("z", { ctrlKey: true })).toBe("undo");
    expect(k("z", { metaKey: true })).toBe("undo");
    expect(k("Z", { ctrlKey: true, shiftKey: true })).toBe("redo");
    expect(k("y", { ctrlKey: true })).toBe("redo");
    expect(k("z")).toBeUndefined();
    expect(k("z", { ctrlKey: true, altKey: true })).toBeUndefined();
  });
});
