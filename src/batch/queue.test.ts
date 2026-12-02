import { describe, expect, it } from "vitest";
import type { SerializeResult } from "../serializer";
import type { BatchItem } from "../store/graph";
import type { Prepared } from "./prepare";
import { runQueue, type QueueDeps } from "./queue";
import { newMuxerData } from "../nodes/defs";

const out = (p: string) => p.replace(/\.mkv$/, " recode.mkv");
/** One Output node per output; `overwrite` is its Overwrite checkbox. */
const prepared = (path: string, outputs = [out(path)], overwrite = false): Prepared => ({
  path,
  graph: { nodes: outputs.map((_, k) => ({ id: `m${k}`, position: { x: 0, y: 0 }, data: { ...newMuxerData("x"), overwrite } })), edges: [] },
  ser: { outputs: outputs.map((o, k) => ({ nodeId: `m${k}`, path: o })) } as unknown as SerializeResult,
  diagnostics: [],
});

function harness(paths: string[], o: { durations?: Record<string, number>; exists?: string[]; errors?: Record<string, string>; outputs?: Record<string, string[]>; overwrite?: boolean } = {}) {
  const items: BatchItem[] = paths.map((path) => ({ path, state: "queued" }));
  const log: string[] = [];
  let running = 0;
  let maxRunning = 0;
  let stop = false;
  const deps: QueueDeps = {
    prepare: async (i) => {
      log.push(`prepare ${i}`);
      const p = prepared(paths[i], o.outputs?.[paths[i]], o.overwrite);
      return o.errors?.[paths[i]] ? { ...p, error: o.errors[paths[i]] } : p;
    },
    exists: async (ps) => ps.map((p) => o.exists?.includes(p) ?? false),
    run: async (p, lane, started) => {
      started(`job-${p.path}`);
      running++;
      maxRunning = Math.max(maxRunning, running);
      log.push(`run ${p.path} on ${lane}`);
      await new Promise((r) => setTimeout(r, o.durations?.[p.path] ?? 5));
      running--;
      return { result: stop ? "cancelled" : "success", jobId: `job-${p.path}` };
    },
    update: (i, patch) => Object.assign(items[i], patch),
    stopped: () => stop,
  };
  return { items, log, deps, maxRunning: () => maxRunning, stop: () => (stop = true) };
}

describe("runQueue", () => {
  it("runs every file, one at a time per lane, preparing the next one ahead", async () => {
    const h = harness(["a.mkv", "b.mkv", "c.mkv"]);
    await runQueue(["a.mkv", "b.mkv", "c.mkv"], { lanes: 1, parallel: 1}, h.deps);
    expect(h.items.map((i) => i.state)).toEqual(["done", "done", "done"]);
    expect(h.items[0].jobId).toBe("job-a.mkv");
    expect(h.maxRunning()).toBe(1);
    // b is prepared before a's encode starts
    expect(h.log.slice(0, 3)).toEqual(["prepare 0", "prepare 1", "run a.mkv on 0"]);
  });

  it("shares the files between GPU lanes by who is free", async () => {
    const files = ["long.mkv", "b.mkv", "c.mkv", "d.mkv", "e.mkv"];
    const h = harness(files, { durations: { "long.mkv": 80 } });
    await runQueue(files, { lanes: 2, parallel: 1}, h.deps);
    expect(h.maxRunning()).toBe(2);
    expect(h.items.map((i) => i.lane)).toEqual([0, 1, 1, 1, 1]);
  });

  it("skips existing outputs, fails clashes and items that can't run", async () => {
    const files = ["a.mkv", "b.mkv", "c.mkv", "d.mkv", "e.mkv"];
    const h = harness(files, { exists: [out("a.mkv")], errors: { "b.mkv": "This file has no stream #1." }, outputs: { "d.mkv": [out("c.mkv")], "e.mkv": ["a.mkv"] } });
    await runQueue(files, { lanes: 1, parallel: 1}, h.deps);
    expect(h.items.map((i) => [i.state, i.error])).toEqual([
      ["skipped", "The output exists (Overwrite is off)."],
      ["failed", "This file has no stream #1."],
      ["done", undefined],
      ["failed", "Writes the same file as c.mkv."],
      ["failed", "Would overwrite another file of the batch."],
    ]);
  });

  it("overwrites when the Output's Overwrite is on", async () => {
    const h = harness(["a.mkv"], { exists: [out("a.mkv")], overwrite: true });
    await runQueue(["a.mkv"], { lanes: 1, parallel: 1}, h.deps);
    expect(h.items[0].state).toBe("done");
  });

  it("stops: the running file is cancelled, the rest never start", async () => {
    const files = ["a.mkv", "b.mkv", "c.mkv"];
    const h = harness(files, { durations: { "a.mkv": 30 } });
    const p = runQueue(files, { lanes: 1, parallel: 1}, h.deps);
    setTimeout(h.stop, 10);
    await p;
    expect(h.items.map((i) => i.state)).toEqual(["cancelled", "cancelled", "cancelled"]);
    expect(h.log.filter((l) => l.startsWith("run"))).toEqual(["run a.mkv on 0"]);
  });
});
