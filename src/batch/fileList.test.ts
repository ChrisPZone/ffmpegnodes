import { describe, expect, it } from "vitest";
import type { BatchState } from "../store/graph";
import { belowFolder, commonFolder, filterFiles, lastBatchItems } from "./fileList";

describe("batch file list", () => {
  it("finds the folder all files share", () => {
    expect(commonFolder(["C:\\v\\a\\1.mts", "C:\\v\\a\\2.mts", "C:\\v\\b\\3.mts"])).toBe("C:\\v\\");
    expect(commonFolder(["C:/v/a.mts", "c:/V/b.mts"])).toBe("C:/v/");
    expect(commonFolder(["C:/v/a.mts"])).toBe("C:/v/");
    // a shared start of names is not a folder
    expect(commonFolder(["C:/video/a.mts", "C:/videos/b.mts"])).toBe("C:/");
    expect(commonFolder(["a.mts", "b.mts"])).toBe("");
    expect(commonFolder([])).toBe("");
    expect(belowFolder("C:\\v\\a\\1.mts", "C:\\v\\")).toBe("a\\1.mts");
  });

  it("filters by every word, below the folder", () => {
    const files = ["C:/v/2019/beach.mts", "C:/v/2020/beach.mts", "C:/v/2020/city.mts"];
    expect(filterFiles(files, "C:/v/", "")).toEqual([0, 1, 2]);
    expect(filterFiles(files, "C:/v/", "2020 BEACH")).toEqual([1]);
    expect(filterFiles(files, "C:/v/", "v/")).toEqual([]);
  });

  it("takes each file's state from the newest batch that ran it", () => {
    const b = (startedAt: number, items: BatchState["items"]): BatchState => ({ id: `b${startedAt}`, seq: startedAt, items, lanes: [undefined], running: false, startedAt, z: 0 });
    const m = lastBatchItems([
      b(2, [{ path: "C:/v/a.mts", state: "done" }]),
      b(1, [
        { path: "C:\\V\\A.mts", state: "failed" },
        { path: "C:/v/b.mts", state: "skipped" },
      ]),
    ]);
    expect(m.get("c:/v/a.mts")?.state).toBe("done");
    expect(m.get("c:/v/b.mts")?.state).toBe("skipped");
  });
});
