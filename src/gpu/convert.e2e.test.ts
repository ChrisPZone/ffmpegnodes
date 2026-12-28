// "Switch to GPU…" against real ffmpeg: a graph runs on the CPU, on CUDA and on Vulkan, and the
// files must have the same size, pixel aspect, bit depth and frames, and look the same.
// Opt-in: FFMPEG_E2E=1 FFMPEG_E2E_NVENC=1 FFMPEG_E2E_VULKAN=1 pnpm vitest run src/gpu
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { convertToGpu, type GpuEnv } from "./convert";
import { encoder, pushNode } from "../test/fixtures";
import { newFilterData, newInputData, newMuxerData } from "../nodes/defs";
import { serialize } from "../serializer";
import type { FilterNodeData, GEdge, GNode, Graph, ParamValues, ProbeResult } from "../model/types";

const APIS = (["cuda", "vulkan"] as const).filter((a) => process.env.FFMPEG_E2E && process.env[a === "cuda" ? "FFMPEG_E2E_NVENC" : "FFMPEG_E2E_VULKAN"]);
const run = promisify(execFile);
let dir = "";
const file = (n: string) => join(dir, n).replace(/\\/g, "/");
const ff = (args: string[]) => run("ffmpeg", ["-hide_banner", "-v", "error", "-y", ...args], { maxBuffer: 1 << 26 });

async function probe(path: string): Promise<ProbeResult> {
  const { stdout } = await run("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", path]);
  return JSON.parse(stdout) as ProbeResult;
}

// libplacebo guesses the colour matrix of untagged video by its size and converts when a filter crosses SD and HD
const TAG = "setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv";
const SOURCES: Record<string, string[]> = {
  hd: ["-vf", `format=yuv420p,${TAG}`, "-c:v", "libx264", "-crf", "8"],
  hd2: ["-vf", `hue=h=90,format=yuv420p,${TAG}`, "-c:v", "libx264", "-crf", "8"],
  ten: ["-vf", `format=yuv420p10le,${TAG}`, "-c:v", "libx265", "-crf", "8", "-x265-params", "log-level=error"],
  pal: ["-vf", `scale=720:576,setsar=64/45,format=yuv420p,${TAG}`, "-c:v", "libx264", "-crf", "8"],
};

const f = (id: string, params: ParamValues = {}): FilterNodeData => ({ ...newFilterData(id), params: { ...newFilterData(id).params, ...params } });
const e = (codec: string, params: ParamValues = {}) => ({ ...encoder("video", codec), params: { ...encoder("video", codec).params, ...params } });

interface Case {
  name: string;
  src: string[];
  filters: FilterNodeData[];
  enc: ReturnType<typeof e>;
  /** Lowest SSIM against the CPU file. */
  min?: number;
  /** Pictures on the GPU all the way: no upload or download in the command. */
  resident?: boolean;
  only?: "cuda" | "vulkan";
}

const x264 = (p: ParamValues = {}) => e("libx264", { crf: 12, ...p });
const CASES: Case[] = [
  { name: "scale", src: ["hd"], filters: [f("scale", { w: "1000", h: "562" })], enc: x264(), resident: true },
  { name: "scale fit", src: ["pal"], filters: [f("scale", { mode: "fit", long: 640 })], enc: x264(), resident: true },
  { name: "remove letterbox", src: ["hd"], filters: [f("letterbox", { top: 140, bottom: 140 })], enc: x264(), resident: true },
  { name: "crop, fps, speed", src: ["hd"], filters: [f("fps", { fps: "12" }), f("crop", { w: "iw-200", h: "800", y: "100" }), f("speed", { factor: 2 })], enc: x264(), resident: true },
  { name: "crop and pad with wide pixels", src: ["pal"], filters: [f("crop", { w: "700", h: "500" }), f("pad", { w: "800", h: "600" })], enc: x264(), resident: true },
  { name: "rotate and flip", src: ["hd"], filters: [f("transpose", { dir: "clock" }), f("flip", { dir: "h" })], enc: x264(), resident: true },
  { name: "rotate with flip, wide pixels", src: ["pal"], filters: [f("transpose", { dir: "cclock_flip" }), f("flip", { dir: "v" })], enc: x264(), resident: true },
  { name: "deinterlace", src: ["hd"], filters: [f("bwdif")], enc: x264(), resident: true, min: 0.93 },
  { name: "overlay", src: ["hd", "pal"], filters: [f("overlay", { x: "100", y: "60" })], enc: x264() },
  { name: "crossfade", src: ["hd", "hd2"], filters: [f("xfade", { transition: "fade", duration: "0.4", offset: "0.2" })], enc: x264({ pix_fmt: "yuv420p" }), only: "vulkan", resident: true },
  ...["wipedown", "slideleft", "slideup", "circleclose", "wipeleft", "circleopen", "pixelize"].map((transition): Case => ({
    name: `crossfade ${transition}`, src: ["hd", "hd2"], filters: [f("xfade", { transition, duration: "0.4", offset: "0.2" })], enc: x264({ pix_fmt: "yuv420p" }), only: "vulkan",
  })),
  { name: "LUT", src: ["hd"], filters: [f("lut3d", { file: "LUT" })], enc: x264({ pix_fmt: "yuv420p" }), only: "vulkan", resident: true },
  { name: "10-bit from 8-bit", src: ["hd"], filters: [], enc: e("libx265", { crf: 14, pix_fmt: "yuv420p10le" }), resident: true },
  { name: "8-bit from 10-bit", src: ["ten"], filters: [], enc: x264({ pix_fmt: "yuv420p" }), resident: true },
  { name: "10-bit scale", src: ["ten"], filters: [f("scale", { w: "960", h: "540" })], enc: e("libx265", { crf: 14 }), resident: true },
  { name: "CPU filter in the middle", src: ["hd"], filters: [f("scale", { w: "1280", h: "720" }), f("hqdn3d"), f("crop", { w: "1000", h: "700" })], enc: x264() },
  { name: "AV1", src: ["hd"], filters: [f("scale", { w: "1280", h: "720" })], enc: e("libsvtav1", { crf: 20, preset: 10 }), resident: true },
];

let env: GpuEnv;
const probes = new Map<string, ProbeResult>();

function graph(c: Case, out: string): Graph {
  const nodes: GNode[] = [];
  const edges: GEdge[] = [];
  let from = c.src.map((s, i) => {
    pushNode(nodes, edges, `in${i}`, { ...newInputData(file(`${s}.mkv`)), probe: probes.get(s) });
    return [`in${i}`, "f0"];
  });
  const link = ([id, pad]: string[], to: string, handle: string) => edges.push({ id: `${id}>${to}.${handle}`, source: id, sourceHandle: pad, target: to, targetHandle: handle });
  c.filters.forEach((d, k) => {
    const data = d.params.file === "LUT" ? { ...d, params: { ...d.params, file: file("look.cube") } } : d;
    pushNode(nodes, edges, `f${k}`, data);
    const pads = d.defId === "overlay" ? ["main", "overlay"] : d.defId === "xfade" ? ["a", "b"] : ["in"];
    from.forEach((s, i) => link(s, `f${k}`, pads[i]));
    from = [[`f${k}`, "out"]];
  });
  pushNode(nodes, edges, "enc", c.enc);
  link(from[0], "enc", "in");
  const mux = newMuxerData(out);
  pushNode(nodes, edges, "mux", mux);
  link(["enc", "out"], "mux", mux.slots[0].id);
  return { nodes, edges };
}

const shape = async (path: string) => {
  const { stdout } = await run("ffprobe", ["-v", "error", "-count_packets", "-select_streams", "v", "-show_entries", "stream=codec_name,width,height,sample_aspect_ratio,pix_fmt,nb_read_packets", "-of", "json", path]);
  const s = (JSON.parse(stdout) as { streams: Record<string, string>[] }).streams[0];
  return { codec: s.codec_name, size: `${s.width}x${s.height}`, sar: s.sample_aspect_ratio ?? "1:1", pix: s.pix_fmt, frames: s.nb_read_packets };
};

async function ssim(a: string, b: string): Promise<number> {
  const { stdout } = await run("ffmpeg", ["-hide_banner", "-v", "error", "-i", a, "-i", b, "-lavfi", "[0:v]settb=1/1000,setpts=N,format=yuv420p,setsar=1[a];[1:v]settb=1/1000,setpts=N,format=yuv420p,setsar=1[b];[a][b]ssim=f=-", "-f", "null", "-"], { maxBuffer: 1 << 26 });
  const all = [...stdout.matchAll(/All:([\d.]+)/g)].map((m) => Number(m[1]));
  return all.reduce((x, y) => x + y, 0) / all.length;
}

describe.skipIf(!APIS.length)("Switch to GPU through ffmpeg", () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "ffmpegnodes-gpu-"));
    // a mild look: R, G and B curves in a 2-point cube
    const cube = ["LUT_3D_SIZE 2"];
    for (const b of [0, 1]) for (const g of [0, 1]) for (const r of [0, 1]) cube.push([0.1 + 0.8 * r, 0.05 + 0.9 * g, 0.2 + 0.6 * b].join(" "));
    writeFileSync(join(dir, "look.cube"), `${cube.join("\n")}\n`);
    await Promise.all(Object.entries(SOURCES).map(([n, args]) => ff(["-f", "lavfi", "-i", "testsrc2=s=1920x1080:r=25:d=0.8", ...args, file(`${n}.mkv`)])));
    for (const n of Object.keys(SOURCES)) probes.set(n, await probe(file(`${n}.mkv`)));
    // device numbers as the app lists them
    const list = async (args: string[], re: RegExp) => {
      const r = await run("ffmpeg", ["-hide_banner", ...args], { maxBuffer: 1 << 26 }).catch((x: { stderr?: string }) => ({ stderr: x.stderr ?? "" }));
      return [...(r.stderr ?? "").matchAll(re)].map((m) => ({ index: Number(m[1]), name: m[2].trim() }));
    };
    let k = 0;
    env = {
      newId: (kind) => `${kind}-e2e${k++}`,
      gpus: APIS.includes("cuda") ? await list(["-f", "lavfi", "-i", "nullsrc", "-c:v", "h264_nvenc", "-gpu", "list", "-f", "null", "-"], /GPU #(\d+) - < (.+?) >/g) : undefined,
      vulkanGpus: APIS.includes("vulkan") ? await list(["-v", "verbose", "-init_hw_device", "vulkan"], /^\S*.*?\s(\d+): (.+?) \(/gm) : undefined,
    };
  }, 60_000);
  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  for (const c of CASES) {
    const apis = APIS.filter((a) => !c.only || c.only === a);
    it.skipIf(!apis.length).concurrent(
      c.name,
      async () => {
        const slug = c.name.replace(/\W+/g, "-");
        const cpu = file(`${slug}.cpu.mkv`);
        await ff(serialize(graph(c, cpu)).args);
        const want = await shape(cpu);
        for (const api of apis) {
          const out = file(`${slug}.${api}.mkv`);
          const r = convertToGpu(graph(c, out), api, env);
          const args = serialize(r.graph).args;
          const line = `${api}: ${args.join(" ")}`;
          await ff(args).catch((x: { stderr?: string }) => expect.fail(`${line}\n${x.stderr}`));
          expect(await shape(out), line).toEqual(want);
          expect(line).toMatch(api === "cuda" ? /_nvenc/ : /-c:v:0 \w+_vulkan/);
          if (c.resident) expect(line).not.toMatch(/hwupload|hwdownload/);
          expect(await ssim(cpu, out), line).toBeGreaterThan(c.min ?? 0.96);
        }
      },
      120_000,
    );
  }
});
