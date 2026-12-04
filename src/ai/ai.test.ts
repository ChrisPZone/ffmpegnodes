import { describe, expect, it } from "vitest";
import type { Graph, InputNodeData, MuxerNodeData, ProbeResult } from "../model/types";
import { FILTERS, defaultParams } from "../nodes/defs/filters";
import { newMuxerData, newSelectorData } from "../nodes/defs";
import { serialize } from "../serializer";
import { filterText, tagInstances } from "../serializer/filtergraph";
import { escapeFilterGraph, escapeOptionValue } from "../serializer/escape";
import { parseFiltergraph } from "../import/filtergraph";
import { buildImportGraph } from "../import/build";
import { extractCommand, readCommand } from "../import/importCommand";
import { aiPrompt, hiddenParts } from "./prompt";

const PROBE: ProbeResult = {
  format: { duration: "5025.3", format_name: "matroska,webm" },
  streams: [
    { index: 0, codec_type: "video", codec_name: "hevc", width: 3840, height: 2160, pix_fmt: "yuv420p10le", avg_frame_rate: "24000/1001", color_transfer: "smpte2084" },
    { index: 1, codec_type: "audio", codec_name: "eac3", sample_rate: "48000", channels: 6, channel_layout: "5.1(side)", tags: { language: "ger" }, disposition: { default: 1 } },
    { index: 2, codec_type: "subtitle", codec_name: "subrip", tags: { language: "eng", title: "Forced" }, disposition: { forced: 1 } },
  ],
};

let ids = 0;
const newId = (kind: string) => `${kind}-${ids++}`;
const imported = (text: string) => buildImportGraph(readCommand(text), { probes: [PROBE], help: {} }, newId).graph;

describe("tagInstances", () => {
  it("names each filter of a node after it", () => {
    expect(tagInstances("scale=1280:-2", "filter-1a")).toBe("scale@filter-1a=1280:-2");
    expect(tagInstances("hflip", "f")).toBe("hflip@f");
    expect(tagInstances("hflip,vflip", "f")).toBe("hflip@f,vflip@f.2");
    expect(tagInstances("trim=start=1,setpts=PTS-STARTPTS", "f~1")).toBe("trim@f~1=start=1,setpts@f~1.2=PTS-STARTPTS");
    expect(tagInstances("null", "a b[c]")).toBe("null@a_b_c_");
  });

  it("doesn't split escaped or quoted commas", () => {
    const text = `drawtext=${escapeFilterGraph(`text=${escapeOptionValue("a, b: 'c'")}:x=1`)}`;
    const tagged = tagInstances(text, "t");
    const f = parseFiltergraph(tagged).filters;
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ name: "drawtext", instance: "t" });
    expect(f[0].args).toEqual(parseFiltergraph(text).filters[0].args);
    expect(tagInstances("pan='stereo|c0=c0,c1=c1',volume=2", "p")).toBe("pan@p='stereo|c0=c0,c1=c1',volume@p.2=2");
    // a generic node's raw options
    expect(tagInstances("vignette=PI/5:eval=frame", "g")).toBe("vignette@g=PI/5:eval=frame");
  });

  it("keeps every curated filter's names and options", () => {
    for (const def of FILTERS) {
      const text = filterText(def, defaultParams(def.params));
      const plain = parseFiltergraph(text).filters;
      const tagged = parseFiltergraph(tagInstances(text, "n-1")).filters;
      expect(tagged.map((f) => f.name), def.id).toEqual(plain.map((f) => f.name));
      expect(tagged.map((f) => f.args), def.id).toEqual(plain.map((f) => f.args));
      expect(tagged.map((f) => f.instance), def.id).toEqual(plain.map((_, k) => (k ? `n-1.${k + 1}` : "n-1")));
    }
  });
});

describe("serialize with instanceIds", () => {
  const text = 'ffmpeg -i in.mkv -filter_complex "[0:v]scale=1920:-2,split=2[v0][v1]" -map [v0] -c:v:0 libx264 -crf:v:0 23 -map [v1] -c:v:1 libx265 -crf:v:1 28 o.mkv';

  it("names the graph's filters but not the ones it adds", () => {
    const g = imported(text);
    const scale = g.nodes.find((n) => n.data.kind === "filter")!;
    const fc = serialize(g, { instanceIds: true }).args;
    expect(fc[fc.indexOf("-filter_complex") + 1]).toBe(`[0:v]scale@${scale.id}=1920:-2,split=2[v0][v1]`);
  });

  it("imports back to the same command", () => {
    const g = imported(text);
    const tagged = serialize(g, { instanceIds: true }).args;
    const back = buildImportGraph(readCommand(["ffmpeg", ...tagged].map((a) => `"${a}"`).join(" ")), { probes: [PROBE], help: {} }, newId);
    expect(serialize(back.graph).args).toEqual(serialize(g).args);
    expect(back.notes.filter((n) => n.text.includes("@"))).toEqual([{ level: "info", text: "Filter names after @ are left out." }]);
  });
});

describe("extractCommand", () => {
  it("takes the command out of an AI answer", () => {
    const answer = "Here you go:\n\n```bash\n# thumbnails\nffmpeg -i in.mkv \\\n  -vf fps=1/5 out.mp4\n```\n\nThis keeps the audio.";
    expect(extractCommand(answer)).toBe("ffmpeg -i in.mkv \\\n  -vf fps=1/5 out.mp4\n");
    expect(readCommand(answer).outputs[0].path).toBe("out.mp4");
  });

  it("skips code blocks without ffmpeg and keeps plain commands", () => {
    expect(extractCommand("```\nls -l\n```\n```powershell\n& ffmpeg.exe -i a.mkv b.mkv\n```")).toBe("& ffmpeg.exe -i a.mkv b.mkv\n");
    expect(extractCommand("$ ffmpeg -i a.mkv b.mkv")).toBe("ffmpeg -i a.mkv b.mkv");
    expect(extractCommand("ffmpeg -i a.mkv b.mkv")).toBe("ffmpeg -i a.mkv b.mkv");
  });
});

describe("aiPrompt", () => {
  it("has the instructions, the command, the streams and the setup", () => {
    const g = imported('ffmpeg -i "C:/v/in.mkv" -vf hflip -c:v libx264 -c:a copy out.mkv');
    const ser = serialize(g, { instanceIds: true });
    const text = aiPrompt({
      args: ser.args,
      inputOrder: ser.inputOrder,
      graph: g,
      flavor: "posix",
      caps: { version: "ffmpeg version 8.0 Copyright (c) 2000-2025 the FFmpeg developers", encoders: [{ name: "libx264", media: "video", codec: "h264", description: "" }, { name: "hevc_nvenc", media: "video", codec: "hevc", description: "" }], muxers: [], filters: [] },
      gpus: [{ index: 0, name: "RTX 4090" }],
    });
    expect(text).toContain("Keep the @ names");
    expect(text).toMatch(/```\nffmpeg -i C:\/v\/in\.mkv -filter_complex "\[0:v\]hflip@filter-\d+\[v\]"/);
    expect(text).toContain("Input 0: C:/v/in.mkv, matroska,webm, 1:23:45");
    expect(text).toContain("  #0 video, hevc, 3840x2160, 23.976 fps, yuv420p10le, HDR PQ");
    expect(text).toContain("  #1 audio, eac3, 5.1(side) (6 ch), 48000 Hz, language ger, default");
    expect(text).toContain('  #2 subtitle, subrip, language eng, title "Forced", forced');
    expect(text).toContain("Setup:\n- ffmpeg version 8.0.\n");
    expect(text).toContain("- Hardware encoders in my ffmpeg: hevc_nvenc.");
    expect(text).toContain("- NVIDIA GPUs: 0: RTX 4090.");
    expect(text).not.toContain("not visible in the command");
    expect(text.endsWith("What I want: ")).toBe(true);
  });

  it("lists the graph parts the command doesn't show", () => {
    const g: Graph = imported("ffmpeg -i in.mkv -c copy out.mkv");
    const inp = g.nodes.find((n) => n.data.kind === "input")!.data as InputNodeData;
    inp.batch = { items: ["*.mkv"] };
    (g.nodes.find((n) => n.data.kind === "muxer")!.data as MuxerNodeData).autoName = { dir: "", prefix: "", suffix: " recode", ext: "" };
    g.nodes.push({ id: "off", type: "ff-muxer", position: { x: 0, y: 0 }, data: { ...newMuxerData("b.mkv"), disabled: true } });
    g.nodes.push({ id: "sel", type: "ff-selector", position: { x: 0, y: 0 }, data: newSelectorData("audio") });
    expect(hiddenParts(g)).toEqual([
      expect.stringMatching(/^Stream Selectors/),
      "in.mkv is one file of a batch: the same graph runs for every file of a list.",
      "Output file names are made from the input file name.",
      "1 more Output is switched off and not in the command.",
    ]);
  });
});
