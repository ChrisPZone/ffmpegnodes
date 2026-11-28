import { describe, expect, it } from "vitest";
import { newPreviewData } from "../nodes/defs";
import { autosaveStore, parseProject, toProject } from "./graph";

const file = (app: string) => JSON.stringify({ app, version: 1, nodes: [], edges: [] });

describe("project files", () => {
  it("opens ffmpegnodes files and those saved before the rename", () => {
    expect(parseProject(file("ffmpegnodes")).app).toBe("ffmpegnodes");
    expect(parseProject(file("ffmpeg-node-gui")).nodes).toEqual([]);
    expect(() => parseProject(file("something-else"))).toThrow(/Not an ffmpegnodes graph file/);
  });

  it("fills in input options added later", () => {
    const old = { kind: "input", path: "a.mkv", options: { ss: "5", t: "", hwaccel: "", hwaccel_device: "", gpuFrames: "auto", threads: "", r: "" } };
    const p = parseProject(JSON.stringify({ app: "ffmpegnodes", version: 1, nodes: [{ id: "i", position: { x: 0, y: 0 }, data: old }], edges: [] }));
    expect(p.nodes[0].data).toMatchObject({ options: { ss: "5", framerate: "", start_number: "", pattern_type: "", loop: "" } });
  });

  it("saves a Preview node's settings, never its image", () => {
    const data = { ...newPreviewData(), time: "55", auto: false };
    const text = JSON.stringify(toProject([{ id: "p", position: { x: 0, y: 0 }, data }] as never, []));
    expect(text).not.toMatch(/blob:|url/);
    expect(parseProject(text).nodes[0].data).toEqual({ kind: "preview", time: "55", auto: false });
  });
});

describe("autosave per window", () => {
  it("keeps the main window in localStorage and new windows in sessionStorage", () => {
    expect(autosaveStore("")).toBe("local");
    expect(autosaveStore("?foo=1")).toBe("local");
    expect(autosaveStore("?window=new")).toBe("session");
  });
});
