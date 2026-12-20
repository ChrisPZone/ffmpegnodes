// Pasted commands through the real ffmpeg: the command as written and the command the imported
// graph serializes to must make the same file (streams, codecs, size, frame count).
// Opt-in (needs ffmpeg/ffprobe with libx264, libx265 and libopus on PATH):  FFMPEG_E2E=1 pnpm test
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FilterHelp, ProbeResult } from "../model/types";
import { parseFilterHelp } from "../nodes/defs/generic";
import { serialize } from "../serializer";
import { validate } from "../validation/diagnostics";
import { negotiate } from "../validation/negotiate";
import { importCommand, readCommand } from "./importCommand";
import { tokenize } from "./tokenize";

const ENABLED = !!process.env.FFMPEG_E2E;

function run(cmd: string, args: string[]) {
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${cmd} failed (${r.status}):\n${r.stderr.slice(-2000)}`);
  return r.stdout;
}
const probe = (path: string, extra: string[] = []) =>
  JSON.parse(run("ffprobe", ["-v", "error", ...extra, "-show_streams", "-show_format", "-of", "json", path])) as ProbeResult;

/** What must match between the two files. */
function summary(path: string) {
  const p = probe(path, ["-count_frames"]);
  return p.streams.map((s) => ({
    type: s.codec_type,
    codec: s.codec_name,
    size: s.width ? `${s.width}x${s.height}` : undefined,
    rate: s.sample_rate,
    channels: s.channels,
    frames: (s as { nb_read_frames?: string }).nb_read_frames,
  }));
}

describe.skipIf(!ENABLED)("import with the real ffmpeg", () => {
  let dir = "";
  let sample = "";

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "ffmpegnodes-import-"));
    sample = join(dir, "sample.mkv");
    run("ffmpeg", [
      "-hide_banner", "-y",
      "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100",
      "-t", "11", "-map", "0", "-map", "1", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac",
      sample,
    ]);
  }, 60_000);

  afterAll(() => dir && rmSync(dir, { recursive: true, force: true }));

  const commands: [string, (out: string) => string][] = [
    ["thumbnails every 5 s as a video", (out) => `ffmpeg -i "${sample}" -vf "fps=1/5,scale=160:-2,settb=AVTB,setpts=N/TB,fps=25" -an -c:v libx264 -pix_fmt yuv420p "${out}.mp4"`],
    ["Scale Fit: longest edge, no upscale", (out) => `ffmpeg -i "${sample}" -vf "scale=w='min(160,iw)':h='min(160,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2" -an -c:v libx264 -preset ultrafast "${out}.mp4"`],
    ["split, generic filter and hstack", (out) => `ffmpeg -i "${sample}" -filter_complex "[0:v]split[a][b];[a]hflip[x];[b]vignette=PI/5[y];[x][y]hstack" -c:v libx264 -preset ultrafast -c:a aac "${out}.mkv"`],
    ["x265, opus and stream specifiers", (out) => `ffmpeg -i "${sample}" -map 0:v -map 0:a -c:v libx265 -crf 30 -preset ultrafast -x265-params log-level=error -c:a libopus -b:a 96k -ar 48000 "${out}.mkv"`],
    // "Copy for AI" names filters after their nodes; ffmpeg must take those names, ".2" and "~" included
    ["filters named after nodes", (out) => `ffmpeg -i "${sample}" -filter_complex "[0:v]split[a][b];[a]hflip@filter-1,vflip@filter-1.2[x];[b]vignette@filter-2~1=PI/5[y];[x][y]hstack@filter-3" -c:v libx264 -preset ultrafast -an "${out}.mkv"`],
    ["trimmed audio only", (out) => `ffmpeg -ss 2 -t 3 -i "${sample}" -af "volume=0.5,atempo=1.25" -vn "${out}.m4a"`],
  ];

  for (const [name, make] of commands) {
    it(name, async () => {
      const text = make(join(dir, name.replace(/\W+/g, "_")));
      const cmd = readCommand(text);
      const r = await importCommand(
        cmd,
        {
          probe: async (path, args) => probe(path, args),
          filterHelp: async (f): Promise<FilterHelp> => parseFilterHelp(run("ffmpeg", ["-hide_banner", "-h", `filter=${f}`])),
        },
        { newId: (() => { let i = 0; return (k: string) => `${k}-${i++}`; })() },
      );
      expect(r.notes.filter((n) => n.level === "error")).toEqual([]);
      const ser = serialize(r.graph);
      expect(validate(r.graph, ser, negotiate(r.graph)).filter((d) => d.severity === "error")).toEqual([]);

      const original = tokenize(text);
      const outPath = original[original.length - 1];
      run("ffmpeg", ["-hide_banner", "-y", "-v", "error", ...original]);
      const want = summary(outPath);

      const imported = ser.args.map((a) => (a === outPath ? outPath.replace(/(\.\w+)$/, ".imported$1") : a));
      run("ffmpeg", ["-hide_banner", "-y", "-v", "error", ...imported]);
      expect(summary(imported[imported.length - 1])).toEqual(want);
    }, 60_000);
  }
});
