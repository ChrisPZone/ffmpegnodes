import { describe, expect, it } from "vitest";
import { finishOutputs, type FinishIpc, type OutputFinish } from "./finishOutputs";

function fakeIpc(fail: { rename?: string; dates?: boolean } = {}) {
  const calls: string[] = [];
  const ipc: FinishIpc = {
    rename: async (part, path) => {
      calls.push(`rename ${part} → ${path}`);
      if (fail.rename === part) throw new Error("locked");
    },
    remove: async (paths) => void calls.push(`remove ${paths.join(" ")}`),
    copyDates: async (from, to) => {
      calls.push(`dates ${from} → ${to}`);
      if (fail.dates) throw new Error("denied");
    },
    exists: async (paths) => paths.map((p) => p.startsWith("a")),
  };
  return { ipc, calls };
}

const OUTS: OutputFinish[] = [
  { path: "a.mkv", partPath: "a.part.mkv", datesFrom: "src.mts" },
  { path: "b.mp4", partPath: "b.part.mp4" },
  { path: "c_%04d.png" },
];

describe("finishing a job's Outputs", () => {
  it("renames the .part files and copies dates on success", async () => {
    const { ipc, calls } = fakeIpc();
    const log: string[] = [];
    expect(await finishOutputs(OUTS, "success", ipc, (l) => log.push(l))).toBe("success");
    expect(calls).toEqual(["rename a.part.mkv → a.mkv", "dates src.mts → a.mkv", "rename b.part.mp4 → b.mp4"]);
    expect(log).toEqual([]);
  });

  it("fails when a rename fails, keeping that .part file", async () => {
    const { ipc, calls } = fakeIpc({ rename: "a.part.mkv" });
    const log: string[] = [];
    expect(await finishOutputs(OUTS, "success", ipc, (l) => log.push(l))).toBe("failed");
    expect(calls).toEqual(["rename a.part.mkv → a.mkv", "rename b.part.mp4 → b.mp4"]);
    expect(log[0]).toMatch(/^✖ .*locked.*stays in a\.part\.mkv/);
  });

  it("only warns when the dates can't be copied", async () => {
    const { ipc } = fakeIpc({ dates: true });
    const log: string[] = [];
    expect(await finishOutputs(OUTS, "success", ipc, (l) => log.push(l))).toBe("success");
    expect(log).toEqual(["⚠ Could not copy the file dates: Error: denied"]);
  });

  it("deletes the .part files on failure", async () => {
    const { ipc, calls } = fakeIpc();
    expect(await finishOutputs(OUTS, "failed", ipc, () => {})).toBe("failed");
    expect(calls).toEqual(["remove a.part.mkv b.part.mp4"]);
  });

  it("keeps them when stopped and says where", async () => {
    const { ipc, calls } = fakeIpc();
    const log: string[] = [];
    expect(await finishOutputs(OUTS, "cancelled", ipc, (l) => log.push(l))).toBe("cancelled");
    expect(calls).toEqual([]);
    expect(log).toEqual(["■ what was written so far is in a.part.mkv"]);
  });
});
