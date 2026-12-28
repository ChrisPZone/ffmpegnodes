import { describe, expect, it } from "vitest";
import type { EncoderParamsNodeData, FilterNodeData, GNode, Graph, InputNodeData, MuxerNodeData, ProbeResult } from "../model/types";
import { serialize } from "../serializer";
import { formatCommand } from "../serializer/shellQuote";
import { escapeFilterGraph, escapeOptionValue } from "../serializer/escape";
import { filterText } from "../serializer/filtergraph";
import { FILTERS, defaultParams } from "../nodes/defs/filters";
import { parseFilterHelp } from "../nodes/defs/generic";
import { MOCK_FILTER_HELP } from "../ipc/mockFilterHelp";
import { tokenize } from "./tokenize";
import { parseFilterArgs, parseFiltergraph } from "./filtergraph";
import { parseArgs } from "./parseArgs";
import { buildImportGraph, type ImportContext } from "./build";
import { encoderSettings } from "./build";
import { curatedFilter } from "./filters";
import { readCommand } from "./importCommand";

const MKV_PROBE: ProbeResult = {
  format: { duration: "10.0", format_name: "matroska,webm" },
  streams: [
    { index: 0, codec_type: "video", codec_name: "h264", width: 3840, height: 2160, pix_fmt: "yuv420p", avg_frame_rate: "24000/1001" },
    { index: 1, codec_type: "audio", codec_name: "eac3", sample_rate: "48000", channels: 6, channel_layout: "5.1" },
    { index: 2, codec_type: "subtitle", codec_name: "subrip", tags: { language: "eng" } },
  ],
};
const PNG_PROBE: ProbeResult = {
  format: { format_name: "png_pipe" },
  streams: [{ index: 0, codec_type: "video", codec_name: "png", width: 200, height: 100, pix_fmt: "rgba" }],
};

let ids = 0;
const newId = (kind: string) => `${kind}-${ids++}`;

function build(text: string, ctx: Partial<ImportContext> = {}) {
  const cmd = readCommand(text);
  const probes = ctx.probes ?? cmd.inputs.map((i) => (/\.png$/.test(i.path) ? PNG_PROBE : MKV_PROBE));
  return buildImportGraph(cmd, { help: {}, ...ctx, probes }, newId);
}
const of = <K extends string>(g: Graph, kind: K) => g.nodes.filter((n) => n.data.kind === kind);

describe("tokenize", () => {
  const samples = [
    ["-i", "in put.mkv", "-filter_complex", "[0:v]scale=1920:-2[v]", "-map", "[v]", "-metadata", "title=It's \"ok\" $HOME", "out.mp4"],
    ["-i", "C:\\Videos\\a b.mkv", "-vf", "drawtext=text='a\\:b':x=10", "", "o.mkv"],
  ];
  for (const flavor of ["posix", "powershell"] as const) {
    it(`reads back what formatCommand writes (${flavor})`, () => {
      for (const args of samples) expect(tokenize(formatCommand("ffmpeg", args, flavor), flavor === "posix" ? "posix" : "windows")).toEqual(args);
    });
  }

  it("joins continued lines and drops the program", () => {
    expect(tokenize('ffmpeg -i input.mp4 \\\n  -vf "fps=1/5" \\\n  out.mp4')).toEqual(["-i", "input.mp4", "-vf", "fps=1/5", "out.mp4"]);
    expect(tokenize("& C:\\ffmpeg\\bin\\ffmpeg.exe -i C:\\in.mkv `\n -c copy C:\\o.mkv")).toEqual(["-i", "C:\\in.mkv", "-c", "copy", "C:\\o.mkv"]);
    expect(tokenize("ffmpeg -i a.mkv ^\r\n -c copy b.mkv")).toEqual(["-i", "a.mkv", "-c", "copy", "b.mkv"]);
  });

  it("refuses pipes and several commands", () => {
    expect(() => tokenize("ffmpeg -i a.mkv -f null - | grep x")).toThrow(/one ffmpeg command/);
    expect(() => tokenize("ffmpeg -i a.mkv b.mkv && ffmpeg -i b.mkv c.mkv")).toThrow(/one ffmpeg command/);
    expect(() => tokenize('ffmpeg -i "a.mkv')).toThrow(/not closed/);
  });
});

describe("filtergraph parser", () => {
  it("reads labels, chains and both escaping levels", () => {
    const g = parseFiltergraph("[0:v][1:v]overlay=W-w-10:10[o];[o]drawtext=text='a\\:b, c':x=5,split=2[x][y]");
    expect(g.filters.map((f) => f.name)).toEqual(["overlay", "drawtext", "split"]);
    expect(g.filters[0]).toMatchObject({ inLabels: ["0:v", "1:v"], outLabels: ["o"], args: [{ value: "W-w-10" }, { value: "10" }] });
    expect(g.filters[1].args).toEqual([{ key: "text", value: "a:b, c" }, { key: "x", value: "5" }]);
    expect(g.filters[2]).toMatchObject({ chainedFrom: 1, outLabels: ["x", "y"] });
  });

  it("reads what the serializer escapes", () => {
    const v = "it's a:b [c], d; e\\f";
    const text = `drawtext=${escapeFilterGraph(`text=${escapeOptionValue(v)}:x=1`)}`;
    expect(parseFiltergraph(text).filters[0].args).toEqual([{ key: "text", value: v }, { key: "x", value: "1" }]);
    expect(parseFilterArgs("320:-2:flags=lanczos")).toEqual([{ value: "320" }, { value: "-2" }, { key: "flags", value: "lanczos" }]);
  });

  it("maps every curated filter back to itself", () => {
    for (const def of FILTERS) {
      // letterbox is crop with detection; number knobs that only drive `build` can't be read back
      const params = defaultParams(def.params);
      if (def.id === "letterbox" || def.params.some((p) => p.ui && p.type !== "enum" && (!p.visibleIf || p.visibleIf(params)))) continue;
      const text = filterText(def, params);
      const g = parseFiltergraph(text);
      if (g.filters.length !== 1) continue; // short chains (trim + setpts) come back as several filters
      const back = curatedFilter(g.filters[0]);
      // presets that `build` turns into numbers (hqdn3d strength) come back as generic nodes
      if (!back && def.build) continue;
      // another curated def may render the same text (e.g. pass filter vs lowpass); it must render it too
      expect(back, def.id).toBeDefined();
      expect(filterText(FILTERS.find((d) => d.id === back!.defId)!, back!.params), def.id).toBe(text);
    }
  });
});

describe("Scale Fit mode import", () => {
  const settings: { long: number; short?: string; divisible?: string; upscale?: boolean }[] = [
    { long: 1280 },
    { long: 1280, divisible: "1", upscale: true },
    { long: 1920, short: "1080" },
    { long: 1920, short: "1080", divisible: "16", upscale: true },
    { long: 1920, short: "1080", divisible: "16" },
  ];
  for (const id of ["scale", "scale_cuda", "scale_vulkan"]) {
    it(`reads ${id} Fit back`, () => {
      const def = FILTERS.find((d) => d.id === id)!;
      for (const s of settings) {
        const text = filterText(def, { ...defaultParams(def.params), mode: "fit", ...(s as Record<string, string | number | boolean>) });
        const back = curatedFilter(parseFiltergraph(text).filters[0]);
        expect(back?.defId, text).toBe(id);
        expect(back!.params, text).toMatchObject({ mode: "fit", long: s.long, short: s.short ?? "", upscale: !!s.upscale, divisible: s.divisible ?? "2" });
        expect(filterText(def, back!.params)).toBe(text);
      }
    });
  }

  it("reads a hand-written Fit with quotes and other options", () => {
    const f = parseFiltergraph("scale=w='min(1280,iw)':h='min(1280,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos").filters[0];
    expect(curatedFilter(f)).toMatchObject({ defId: "scale", params: { mode: "fit", long: 1280, short: "", upscale: false, divisible: "2", flags: "lanczos" } });
  });

  it("reads width / height and keeps the width × height fields", () => {
    const [named, back] = ["scale=width=640:height=-2", "scale=width='min(1280,iw)':height='min(1280,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2"].map(
      (t) => curatedFilter(parseFiltergraph(t).filters[0]),
    );
    expect(named).toMatchObject({ defId: "scale", params: { mode: "size", w: "640", h: "-2" } });
    expect(back).toMatchObject({ defId: "scale", params: { mode: "fit", long: 1280, w: "1920", h: "-2" } });
  });

  it("reads square pixels back", () => {
    const def = FILTERS.find((d) => d.id === "scale")!;
    const text = filterText(def, { ...defaultParams(def.params), mode: "fit", short: "1080", reset_sar: true });
    expect(curatedFilter(parseFiltergraph(text).filters[0])).toMatchObject({ defId: "scale", params: { mode: "fit", long: 1920, short: "1080", reset_sar: true } });
  });

  it("leaves other expressions to the width × height mode or a generic node", () => {
    expect(curatedFilter(parseFiltergraph("scale=w=min(1280\\,iw):h=-2").filters[0])?.params.mode).not.toBe("fit");
    expect(curatedFilter(parseFiltergraph("scale=w=min(1280\\,iw):h=min(720\\,ih):force_original_aspect_ratio=increase").filters[0])).toBeUndefined();
  });
});

describe("parseArgs", () => {
  it("splits inputs, outputs, specifiers and globals", () => {
    const c = parseArgs(["-y", "-hide_banner", "-ss", "10", "-i", "a.mkv", "-vcodec", "libx264", "-b:v:0", "2M", "-an", "o.mp4"]);
    expect(c.overwrite).toBe(true);
    expect(c.inputs).toEqual([{ path: "a.mkv", opts: [{ name: "ss", spec: "", value: "10", flag: "-ss" }] }]);
    expect(c.outputs[0].opts.map((o) => [o.name, o.spec, o.value])).toEqual([
      ["c", "v", "libx264"],
      ["b", "v:0", "2M"],
      ["an", "", undefined],
    ]);
  });
});

describe("import", () => {
  it("builds the thumbnail command from plain ffmpeg", () => {
    const probe = { ...MKV_PROBE, streams: MKV_PROBE.streams.slice(0, 2) };
    const r = build('ffmpeg -i /v/input.mp4 -vf "fps=1/5,scale=320:-2,settb=AVTB,setpts=N/TB,fps=25" -an -c:v libx264 -pix_fmt yuv420p thumbs.mp4', { probes: [probe] });
    const g = r.graph;
    const filters = of(g, "filter") as GNode<FilterNodeData>[];
    expect(filters.map((f) => f.data.generic?.name ?? f.data.defId)).toEqual(["fps", "scale", "settb", "setpts", "fps"]);
    expect(of(g, "encoder")).toHaveLength(1);
    const params = of(g, "encparams")[0].data as EncoderParamsNodeData;
    expect(params).toMatchObject({ codec: "libx264", params: { pix_fmt: "yuv420p", rc: "crf" }, extra: [] });
    const mux = of(g, "muxer")[0].data as MuxerNodeData;
    expect(mux.path).toBe("/v/thumbs.mp4");
    expect(serialize(g).args).toEqual([
      "-i", "/v/input.mp4",
      "-filter_complex", "[0:v]fps=1/5,scale=320:-2,settb=AVTB,setpts=N/TB,fps=25[v]",
      "-map", "[v]", "-c:v:0", "libx264", "-crf:v:0", "23", "-pix_fmt:v:0", "yuv420p",
      "/v/thumbs.mp4",
    ]);
    expect(r.notes.filter((n) => n.level !== "info")).toEqual([]);
    expect(serialize(g).diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  });

  // serializer output → import → serializer output
  const roundTrips: [string, string][] = [
    ["filters into two encoders", 'ffmpeg -i in.mkv -filter_complex "[0:v]scale=1920:-2[v];[0:a]loudnorm[a]" -map "[v]" -c:v:0 libx265 -crf:v:0 22 -preset:v:0 slow -profile:v:0 main10 -pix_fmt:v:0 yuv420p10le -tag:v:0 hvc1 -map "[a]" -c:a:0 aac -b:a:0 192k -ar:a:0 48000 -movflags +faststart out.mp4'],
    ["stream copy", "ffmpeg -i in.mkv -map 0:v -c:v:0 copy -map 0:s -c:s:0 copy out.mkv"],
    ["split", 'ffmpeg -i in.mkv -filter_complex "[0:v]scale=1920:-2,split=2[v0][v1]" -map [v0] -c:v:0 libx264 -crf:v:0 23 -map [v1] -c:v:1 libx265 -crf:v:1 28 o.mkv'],
    ["two outputs", 'ffmpeg -i in.mkv -filter_complex "[0:a]volume=0.5,asplit=2[a0][a1]" -map [a0] -c:a:0 aac -b:a:0 192k -movflags +faststart a.m4a -map [a1] -c:a:0 aac -b:a:0 192k b.mkv'],
    ["two inputs", 'ffmpeg -i bg.mkv -i logo.png -filter_complex "[0:v][1:v]overlay=W-w-10:10[v]" -map [v] -c:v:0 libx264 -crf:v:0 23 -map 0:a -c:a:0 copy -movflags +faststart o.mp4'],
    ["input options and metadata", "ffmpeg -ss 00:01:00 -t 30 -i in.mkv -map 0:a -c:a:0 copy -metadata:s:a:0 language=ger -metadata:s:a:0 title=Deutsch -disposition:a:0 default -metadata title=Film out.mkv"],
    ["CBR", "ffmpeg -i in.mkv -map 0:v -c:v:0 libx264 -b:v:0 4M -bufsize:v:0 8M -minrate:v:0 4M -maxrate:v:0 4M o.mkv"],
    ["one still", 'ffmpeg -i in.mkv -filter_complex "[0:v]scale=640:-2[v]" -map [v] -c:v:0 png -frames:v 1 -update 1 still.png'],
    ["Vulkan decode into a Vulkan filter", 'ffmpeg -hwaccel vulkan -hwaccel_output_format vulkan -i in.mkv -filter_complex "[0:v]fruc_vulkan=fps=50:perf=medium:grid=2,hwdownload,format=nv12[v]" -map [v] -c:v:0 libx264 -crf:v:0 20 o.mkv'],
    ["Vulkan upload", 'ffmpeg -init_hw_device vulkan=vk:1 -filter_hw_device vk -hwaccel vulkan -hwaccel_device 1 -i in.mkv -filter_complex "[0:v]crop=iw:ih-280:0:140,format=nv12,hwupload,nlmeans_vulkan=s=3,hwdownload,format=nv12[v]" -map [v] -c:v:0 libx264 -crf:v:0 23 o.mkv'],
    ["Vulkan encoder", 'ffmpeg -init_hw_device vulkan=vk -filter_hw_device vk -i in.mkv -filter_complex "[0:v]format=nv12,hwupload[v]" -map [v] -c:v:0 hevc_vulkan -b:v:0 8M -maxrate:v:0 12M -quality:v:0 2 -profile:v:0 main10 -rc_mode:v:0 vbr o.mkv'],
    ["CUDA generic filters", 'ffmpeg -hwaccel cuda -hwaccel_output_format cuda -i in.mkv -filter_complex "[0:v]yadif_cuda=mode=send_field,hwdownload,format=nv12[v]" -map [v] -c:v:0 libx264 -crf:v:0 23 o.mkv'],
    ["CUDA upload", 'ffmpeg -i in.mkv -filter_complex "[0:v]format=nv12,hwupload_cuda,bilateral_cuda=sigmaS=2,hwdownload,format=nv12[v]" -map [v] -c:v:0 libx264 -crf:v:0 23 o.mkv'],
    ["escaped drawtext", "ffmpeg -i in.mkv -filter_complex \"[0:v]drawtext=text=a\\\\\\:b\\, c:fontsize=48:fontcolor=white:x=(w-text_w)/2:y=h-text_h-40[v]\" -map [v] -c:v:0 libx264 -crf:v:0 23 o.mkv"],
  ];
  for (const [name, text] of roundTrips) {
    it(`round trip: ${name}`, () => {
      const r = build(text);
      expect(serialize(r.graph).args).toEqual(tokenize(text));
    });
  }

  it("reads every GPU geometry node back from its command", () => {
    const cases: [string, Record<string, string | number>][] = [
      ["crop_cuda", { w: "1280", h: "in_h-100", x: "", y: "40" }],
      ["crop_cuda", { w: "iw", h: "800", x: "", y: "" }],
      ["pad_cuda", {}],
      ["transpose_cuda", { dir: "hflip" }],
      ["overlay_cuda", {}],
      ["thumbnail_cuda", { n: 50 }],
      ["scale_vulkan", { w: "1280", h: "-2", format: "p010le", scaler: "lanczos" }],
      ["crop_vulkan", { w: "1280", h: "in_h-100", x: "", y: "40" }],
      ["pad_vulkan", { color: "red" }],
      ...["clock", "cclock", "reversal", "hflip", "vflip", "clock_flip", "cclock_flip"].map((dir): [string, Record<string, string>] => ["transpose_vulkan", { dir }]),
      ["lut3d_vulkan", { lut: "C:/luts/my look.cube" }],
      ["bwdif_vulkan", { mode: "send_field" }],
      ["overlay_vulkan", { x: 20, y: 10 }],
      ["xfade_vulkan", { transition: "wipeleft" }],
    ];
    for (const [id, params] of cases) {
      const def = FILTERS.find((d) => d.id === id)!;
      const text = filterText(def, { ...defaultParams(def.params), ...params }, { media: "video" });
      const api = id.endsWith("cuda") ? "cuda" : "vulkan";
      const two = def.inputs({}).length > 1;
      const r = build(`ffmpeg -hwaccel ${api} -hwaccel_output_format ${api} -i in.mkv ${two ? `-hwaccel ${api} -hwaccel_output_format ${api} -i b.mkv ` : ""}-filter_complex "[0:v]${two ? "[1:v]" : ""}${text.replace(/\\/g, "\\\\")}[v]" -map [v] -c:v:0 ${api === "cuda" ? "hevc_nvenc" : "hevc_vulkan"} o.mkv`);
      const fs = of(r.graph, "filter").map((n) => n.data as FilterNodeData);
      expect(fs.map((f) => f.defId), text).toEqual([id]);
      expect(fs[0].params, text).toMatchObject(params);
      const args = serialize(r.graph).args;
      expect(args[args.indexOf("-filter_complex") + 1], text).toContain(text);
    }
  });

  it("keeps a lone libplacebo format conversion and a setsar that does something", () => {
    const ids = (text: string) => of(build(text).graph, "filter").map((n) => (n.data as FilterNodeData).defId);
    const vk = (chain: string) => `ffmpeg -hwaccel vulkan -hwaccel_output_format vulkan -i in.mkv -filter_complex "[0:v]${chain}[v]" -map [v] -c:v:0 hevc_vulkan o.mkv`;
    expect(ids(vk("libplacebo=format=p010le"))).toEqual(["scale_vulkan"]);
    expect(serialize(build(vk("libplacebo=format=p010le")).graph).args.join(" ")).toContain("libplacebo=w=iw:h=ih:format=p010le");
    expect(ids(vk("libplacebo=crop_x=iw:crop_w=-iw:apply_dolbyvision=0,setsar=1"))).toEqual(["transpose_vulkan", "setsar"]);
    const pad = "libplacebo=w=2000:h=1200:pos_x=0:pos_y=0:pos_w=iw:pos_h=ih:fillcolor=black:apply_dolbyvision=0";
    expect(ids(vk(`${pad},setsar=1`))).toEqual(["pad_vulkan"]);
    expect(ids(vk(`${pad},setsar=4/3`))).toEqual(["pad_vulkan", "setsar"]);
  });

  it("splits a crop that a scale_cuda resizes as well", () => {
    const r = build('ffmpeg -hwaccel cuda -hwaccel_output_format cuda -i in.mkv -filter_complex "[0:v]crop=1280:720:0:0,scale_cuda=640:360[v]" -map [v] -c:v:0 h264_nvenc o.mkv');
    expect(of(r.graph, "filter").map((n) => (n.data as FilterNodeData).defId)).toEqual(["crop_cuda", "scale_cuda"]);
  });

  it("fixes a Vulkan filter that gets frames in system memory, and reads named Vulkan devices", () => {
    const r = build('ffmpeg -hwaccel vulkan -i "in.mp4" -filter_complex "[0:v]fruc_vulkan=perf=medium:grid=2[v]" -map "[v]" -c:v:0 libx264 -crf:v:0 20 -map 0:a -c:a:0 aac -b:a:0 192k "out.mp4"');
    const line = serialize(r.graph).args.join(" ");
    const f = of(r.graph, "filter")[0].data as FilterNodeData;
    expect(f.defId).toBe("fruc_vulkan");
    expect(line).toContain("-hwaccel vulkan -hwaccel_output_format vulkan -i in.mp4 -filter_complex [0:v]fruc_vulkan=perf=medium:grid=2,hwdownload,format=nv12[v]");
    const named = build("ffmpeg -init_hw_device vulkan=gpu:1 -filter_hw_device gpu -hwaccel vulkan -hwaccel_device gpu -i in.mkv -map 0:a -c:a:0 copy o.mkv");
    expect((of(named.graph, "input")[0].data as InputNodeData).options.hwaccel_device).toBe("1");
    expect(named.notes.filter((n) => n.level !== "info")).toEqual([]);
  });

  it("sets CRF mode for -crf and keeps unknown options as extras", () => {
    const r = encoderSettings("libx264", "video", [
      { name: "crf", value: "20" },
      { name: "g", value: "48" },
    ]);
    expect(r.params).toMatchObject({ rc: "crf", crf: 20 });
    expect(r.extra).toEqual([{ key: "g", value: "48" }]);
    const b = encoderSettings("libx264", "video", [{ name: "b", value: "3M" }]);
    expect(b.params).toMatchObject({ rc: "abr", b: "3M" });
  });

  it("shares one parameters node between encoders with the same settings", () => {
    const r = build('ffmpeg -i in.mkv -filter_complex "[0:v]split[a][b];[a]scale=1280:-2[x];[b]scale=640:-2[y]" -map [x] -map [y] -c:v libx264 -crf 22 -map 0:a -c:a:0 aac -b:a 160k o.mkv -map [x] -c:v libx265 -c:a aac -b:a 160k -map 0:a o2.mkv');
    expect(of(r.graph, "encoder")).toHaveLength(5);
    const params = of(r.graph, "encparams") as GNode<EncoderParamsNodeData>[];
    expect(params.map((p) => p.data.codec).sort()).toEqual(["aac", "libx264", "libx265"]);
    const x264 = params.find((p) => p.data.codec === "libx264")!;
    expect(r.graph.edges.filter((e) => e.source === x264.id)).toHaveLength(2);
    expect(new Set(r.graph.edges.map((e) => e.id)).size).toBe(r.graph.edges.length);
  });

  it("follows ffmpeg's own stream choice without -map", () => {
    const r = build("ffmpeg -i in.mkv -c:v libx265 -crf 26 -c:a copy out.mkv");
    expect(serialize(r.graph).args).toEqual(["-i", "in.mkv", "-map", "0:v", "-c:v:0", "libx265", "-crf:v:0", "26", "-map", "0:a", "-c:a:0", "copy", "-map", "0:s", "-c:s:0", "ass", "out.mkv"]);
    const mp4 = build("ffmpeg -i in.mkv -vn out.m4a");
    expect(serialize(mp4.graph).args).toEqual(["-i", "in.mkv", "-map", "0:a", "-c:a:0", "aac", "-b:a:0", "192k", "out.m4a"]);
  });

  it("reads -map forms and negative maps", () => {
    const r = build("ffmpeg -i in.mkv -map 0 -map -0:s -c copy out.mkv");
    expect(serialize(r.graph).args).toEqual(["-i", "in.mkv", "-map", "0:v", "-c:v:0", "copy", "-map", "0:a", "-c:a:0", "copy", "out.mkv"]);
  });

  it("uses generic options from the help text and keeps the rest verbatim", () => {
    const help = { vignette: parseFilterHelp(MOCK_FILTER_HELP.vignette) };
    const caps = { version: "", encoders: [], muxers: [], filters: [{ name: "vignette", io: "V->V", description: "" }] };
    const r = build("ffmpeg -i in.mkv -vf vignette=PI/5:mode=backward -c:v libx264 o.mkv", { help, caps });
    const f = of(r.graph, "filter")[0].data as FilterNodeData;
    expect(f.params).toMatchObject({ angle: "PI/5", mode: "backward" });
    const raw = build("ffmpeg -i in.mkv -vf vignette=PI/5:mode=backward -c:v libx264 o.mkv", { caps });
    expect((of(raw.graph, "filter")[0].data as FilterNodeData).params._raw).toBe("PI/5:mode=backward");
    expect(serialize(raw.graph).args).toContain("[0:v]vignette=PI/5:mode=backward[v]");
  });

  it("drops split, hwupload and hwdownload, which ffmpegnodes adds itself", () => {
    const r = build('ffmpeg -i in.mkv -filter_complex "[0:v]split[a][b];[a]scale=1280:-2[x];[b]scale=640:-2[y]" -map [x] -c:v libx264 a.mkv -map [y] -c:v libx264 b.mkv');
    expect(of(r.graph, "filter")).toHaveLength(2);
    expect(r.notes.some((n) => /split is left out/.test(n.text))).toBe(true);
    expect(serialize(r.graph).args.join(" ")).toContain("[0:v]scale=1280:-2[v0];[0:v]scale=640:-2[v1]");
  });

  it("keeps an unreadable input unwired and says so", () => {
    const r = buildImportGraph(readCommand("ffmpeg -i nope.mkv -c copy o.mkv"), { probes: [undefined], probeErrors: ["No such file"], help: {} }, newId);
    expect(r.notes.some((n) => n.level === "warning" && /nope\.mkv/.test(n.text))).toBe(true);
    expect((of(r.graph, "input")[0].data as InputNodeData).probeError).toBe("No such file");
  });

  it("reuses an Input with the same file and puts the import below the graph", () => {
    const existing: Graph = {
      nodes: [{ id: "old", position: { x: 100, y: 400 }, data: { ...(build("ffmpeg -i in.mkv -c copy o.mkv").graph.nodes.find((n) => n.data.kind === "input")!.data as InputNodeData) } }],
      edges: [],
    };
    const r = build("ffmpeg -i in.mkv -c copy o2.mkv", { existing });
    expect(r.reused).toEqual(["old"]);
    expect(of(r.graph, "input")).toHaveLength(0);
    expect(r.graph.edges.every((e) => e.source === "old" || r.graph.nodes.some((n) => n.id === e.source))).toBe(true);
    expect(Math.min(...r.graph.nodes.map((n) => n.position.y))).toBeGreaterThan(400);
  });

  it("notes what it can't import", () => {
    const r = build("ffmpeg -i in.mkv -map_metadata -1 -movflags +faststart+frag_keyframe -c copy o.mp4");
    expect(r.notes.map((n) => n.text)).toEqual(expect.arrayContaining([expect.stringMatching(/-map_metadata/), expect.stringMatching(/frag_keyframe/)]));
  });
});
