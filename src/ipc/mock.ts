// Browser-only stand-in for the Rust backend. Probes are invented from the file extension.
import { findCommand } from "../import/importCommand";
import type { AiProtocol } from "../ai/providers";
import type { Capabilities, ProbeResult, StreamInfo } from "../model/types";
import { extOf, isSequencePattern } from "../model/sequence";
import { EXT_FORMAT } from "../validation/compat";
import { FILTERS } from "../nodes/defs/filters";
import type { JobHandlers } from "./ffmpeg";
import { MOCK_FILTER_HELP, MOCK_FILTERS } from "./mockFilterHelp";

const CAPS: Capabilities = {
  version: "ffmpeg version mock (browser mode — run inside Tauri for the real thing)",
  encoders: [
    ...[["libx264", "h264"], ["libx265", "hevc"], ["libsvtav1", "av1"], ["libvpx-vp9", "vp9"], ["h264_nvenc", "h264"], ["hevc_nvenc", "hevc"], ["prores_ks", "prores"], ["gif", "gif"], ["png", "png"], ["tiff", "tiff"], ["dpx", "dpx"], ["exr", "exr"], ["mjpeg", "mjpeg"]].map(([name, codec]) => ({ name, codec, media: "video" as const, description: name })),
    ...[["aac", "aac"], ["libopus", "opus"], ["libmp3lame", "mp3"], ["flac", "flac"], ["ac3", "ac3"], ["eac3", "eac3"], ["alac", "alac"], ["pcm_s16le", "pcm_s16le"], ["pcm_s24le", "pcm_s24le"], ["pcm_f32le", "pcm_f32le"]].map(([name, codec]) => ({ name, codec, media: "audio" as const, description: name })),
    ...[["mov_text", "mov_text"], ["srt", "subrip"], ["ass", "ass"], ["webvtt", "webvtt"]].map(([name, codec]) => ({ name, codec, media: "subtitle" as const, description: name })),
  ],
  muxers: ["mp4", "mov", "matroska", "webm", "mpegts", "mp3", "flac", "wav", "ogg", "adts", "srt", "gif", "image2"].map((name) => ({ name, description: name })),
  filters: [
    ...FILTERS.map((f) => ({ name: f.ffName, io: f.media === "audio" ? "A->A" : "V->V", description: f.description })),
    ...MOCK_FILTERS.filter((m) => !FILTERS.some((f) => f.ffName === m.name)),
    // a few GPU filters without curated nodes, to show them as generic nodes
    { name: "yadif_cuda", io: "V->V", description: "Deinterlace CUDA frames" },
    { name: "overlay_cuda", io: "VV->V", description: "Overlay one video on top of another using CUDA" },
    { name: "hflip_vulkan", io: "V->V", description: "Horizontally flip the input video in Vulkan" },
    { name: "hwupload_cuda", io: "V->V", description: "Upload a system memory frame to a CUDA device." },
  ],
};

const video = (index: number): StreamInfo => ({
  index,
  codec_type: "video",
  codec_name: "h264",
  profile: "High",
  width: 1920,
  height: 1080,
  pix_fmt: "yuv420p",
  avg_frame_rate: "30000/1001",
  r_frame_rate: "30000/1001",
  bit_rate: "8250000",
});
const audio = (index: number, lang = "eng"): StreamInfo => ({
  index,
  codec_type: "audio",
  codec_name: "aac",
  sample_rate: "48000",
  channels: 2,
  channel_layout: "stereo",
  bit_rate: "192000",
  tags: { language: lang },
});

/** Folder contents for browser mode: an EXR sequence with two gaps and a PNG sequence. */
const MOCK_DIR = [
  ...Array.from({ length: 240 }, (_, i) => 1001 + i).filter((n) => n !== 1100 && n !== 1101).map((n) => `shot_${n}.exr`),
  ...Array.from({ length: 120 }, (_, i) => `frame_${String(i + 1).padStart(4, "0")}.png`),
  "notes.txt",
];

/** What a batch pattern matches in browser mode, in any folder. */
const MOCK_BATCH = ["Episode 01.mkv", "Episode 02.mkv", "Episode 03.mkv", "Episode 04.mkv", "Episode 05.mkv", "trailer.mp4", "notes.txt"];

const argOf = (args: string[], flag: string) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};

function fakeProbe(path: string, inputArgs: string[] = []): ProbeResult {
  const ext = extOf(path);
  if (isSequencePattern(path) && ["png", "jpg", "jpeg", "tif", "tiff", "dpx", "exr", "bmp", "webp", "tga"].includes(ext)) {
    // image2 reads up to the first gap; the mock just assumes 240 frames
    const rate = argOf(inputArgs, "-framerate") ?? "25";
    const loop = argOf(inputArgs, "-loop") === "1";
    const fps = rate.includes("/") ? Number(rate.split("/")[0]) / Number(rate.split("/")[1]) : Number(rate) || 25;
    const codec = ext === "jpg" || ext === "jpeg" ? "mjpeg" : ext === "tif" ? "tiff" : ext;
    const pix_fmt = ext === "exr" ? "gbrapf32le" : ext === "dpx" ? "gbrp10le" : "rgb24";
    return {
      streams: [{ index: 0, codec_type: "video", codec_name: codec, width: 1920, height: 1080, pix_fmt, avg_frame_rate: rate, r_frame_rate: rate }],
      format: { filename: path, format_name: "image2", duration: loop ? undefined : (240 / fps).toFixed(6) },
    };
  }
  let streams: StreamInfo[];
  if (["mp3", "m4a", "aac", "flac", "wav", "ogg", "opus"].includes(ext)) streams = [audio(0)];
  else if (["png", "jpg", "jpeg", "tif", "tiff", "dpx", "exr", "bmp", "webp", "tga"].includes(ext)) streams = [{ index: 0, codec_type: "video", codec_name: ext === "jpg" || ext === "jpeg" ? "mjpeg" : ext, width: 400, height: 200, pix_fmt: "rgba" }];
  else if (["srt", "ass", "vtt"].includes(ext)) streams = [{ index: 0, codec_type: "subtitle", codec_name: ext === "srt" ? "subrip" : ext }];
  else if (ext === "mkv") streams = [video(0), audio(1, "eng"), audio(2, "ger"), { index: 3, codec_type: "subtitle", codec_name: "subrip", tags: { language: "eng" } }];
  else streams = [video(0), audio(1)];
  return { streams, format: { filename: path, format_name: ext, duration: "12.000000" } };
}

const files = new Map<string, string>();
const timers = new Map<string, { timer: ReturnType<typeof setInterval>; h: JobHandlers }>();
const stepCancels = new Map<string, () => void>();
/** Jobs stopped with cancel(), like the Rust job table's `stopped` flag. */
const stoppedJobs = new Set<string>();

/** Counts to `total` over `ms`; rejects with "cancelled" when cancel(stepId) is called. */
function mockStep(stepId: string, total: number, ms: number, onProgress: (done: number, total?: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const timer = setInterval(() => {
      const f = Math.min(1, (Date.now() - start) / ms);
      onProgress(Math.round(f * total), total);
      if (f >= 1) {
        clearInterval(timer);
        stepCancels.delete(stepId);
        resolve();
      }
    }, 100);
    stepCancels.set(stepId, () => {
      clearInterval(timer);
      stepCancels.delete(stepId);
      reject(new Error("cancelled"));
    });
  });
}

export const mockBackend = {
  /** A configured path containing "missing" fails like a missing binary, to try the warning. */
  async capabilities(ffmpegPath = "") {
    if (ffmpegPath.includes("missing")) throw `Could not start '${ffmpegPath}': not found (mock).`;
    return CAPS;
  },
  async ffprobeVersion(ffprobePath = "") {
    if (ffprobePath.includes("missing")) throw `Could not start '${ffprobePath}': not found (mock).`;
    return "ffprobe version mock";
  },
  async gpus() {
    return [
      { index: 0, name: "NVIDIA GeForce RTX 4090 (mock)" },
      { index: 1, name: "NVIDIA RTX A2000 (mock)" },
    ];
  },
  /** Vulkan numbers the same GPUs in another order than CUDA. */
  async vulkanGpus() {
    return [
      { index: 0, name: "NVIDIA RTX A2000 (mock)" },
      { index: 1, name: "NVIDIA GeForce RTX 4090 (mock)" },
    ];
  },
  /** A test card instead of an ffmpeg frame: size from a scale= in the filtergraph, -ss and the filters printed on it. */
  async frame(key: string, args: string[]): Promise<Blob> {
    mockFrameCancels.get(key)?.();
    const cancelled = new Promise<never>((_, reject) => mockFrameCancels.set(key, () => reject(new Error("cancelled"))));
    await Promise.race([new Promise((r) => setTimeout(r, 350)), cancelled]);
    mockFrameCancels.delete(key);
    return mockFrame(args);
  },
  cancelFrame(key: string) {
    mockFrameCancels.get(key)?.();
    mockFrameCancels.delete(key);
  },
  async aiHasToken(url: string) {
    return mockTokens.has(new URL(url).origin);
  },
  async aiSetToken(url: string, token: string) {
    const server = new URL(url).origin;
    if (token.trim()) mockTokens.add(server);
    else mockTokens.delete(server);
    return true;
  },
  async aiRequest(id: string, _url: string, protocol: AiProtocol, body?: string) {
    const cancelled = new Promise<never>((_, reject) => mockAiCancels.set(id, () => reject(new Error("cancelled"))));
    await Promise.race([new Promise((r) => setTimeout(r, body?.includes("slow") ? 30000 : 900)), cancelled]);
    mockAiCancels.delete(id);
    return mockAi(protocol, body);
  },
  aiCancel(id: string) {
    mockAiCancels.get(id)?.();
    mockAiCancels.delete(id);
  },
  async letterbox(width: number, height: number) {
    await new Promise((r) => setTimeout(r, 600));
    const bar = Math.round((height * 0.13) / 2) * 2; // 1080 → 140
    const side = Math.round((width * 0.05) / 2) * 2; // 1920 → 96
    return { top: bar, bottom: bar, left: side, right: side, width, height, usable: 8, sampled: 9, warning: null };
  },
  async filterHelp(name: string) {
    await new Promise((r) => setTimeout(r, 150));
    const text = MOCK_FILTER_HELP[name];
    if (text) return text;
    const f = CAPS.filters.find((x) => x.name === name);
    if (!f) throw new Error(`This ffmpeg has no filter named '${name}' (mock)`);
    // browser mode only knows a few help texts: pads from the io string, no options
    return `Filter ${name}\n  ${f.description}\n`;
  },
  async probe(path: string, inputArgs: string[] = []) {
    await new Promise((r) => setTimeout(r, 150));
    if (!path.includes(".")) throw new Error(`${path}: No such file or directory (mock)`);
    return fakeProbe(path, inputArgs);
  },
  async listDir(_path: string) {
    return MOCK_DIR;
  },
  /** Patterns match MOCK_BATCH (same folder, any extension filter); plain paths are kept. */
  async expandBatch(items: string[]) {
    await new Promise((r) => setTimeout(r, 100));
    const files: string[] = [];
    const unmatched: string[] = [];
    for (const raw of items) {
      const item = raw.trim();
      if (!item) continue;
      let found: string[];
      if (/[*?]/.test(item)) {
        const dir = item.replace(/[\\/][^\\/]*$/, "").replace(/[\\/]\*\*$/, "");
        const name = item.split(/[\\/]/).pop() ?? "";
        const re = new RegExp(`^${name.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "i");
        found = MOCK_BATCH.filter((n) => re.test(n)).map((n) => `${dir}/${n}`);
      } else found = item.includes(".") ? [item] : [];
      if (!found.length) unmatched.push(item);
      for (const f of found) if (!files.includes(f)) files.push(f);
    }
    return { files, unmatched };
  },
  async exrChannels(path: string) {
    await new Promise((r) => setTimeout(r, 100));
    if (extOf(path) !== "exr") throw new Error("Not an EXR file. (mock)");
    const rgb = (l: string) => ["B", "G", "R"].map((c) => `${l}.${c}`);
    // "multipart" in the name: a Blender-style file, every channel prefixed, one layer per part
    if (path.includes("multipart")) return { parts: ["Output", "Diffuse Color", "Glossy Color"].map((name) => ({ name, channels: [`${name}.A`, ...rgb(name)] })) };
    return { parts: [{ name: null, channels: ["A", "B", "G", "R", ...rgb("diffuse"), ...rgb("specular"), "N.X", "N.Y", "N.Z", "depth.Z"] }] };
  },
  async run(jobId: string, args: string[], h: JobHandlers) {
    h.onLog(`[mock] ffmpeg ${args.join(" ")}`);
    for (const line of mockOutputLog(args)) h.onLog(line);
    let t = 0;
    let frame = 0;
    const timer = setInterval(() => {
      const speed = 1.1 + Math.random() * 0.3;
      t = Math.min(12, t + 0.25 * speed);
      frame = Math.round(t * 25);
      const end = t >= 12;
      h.onProgress({
        frame: String(frame),
        fps: (25 * speed).toFixed(2),
        bitrate: `${(2400 + Math.random() * 400).toFixed(1)}kbits/s`,
        total_size: String(Math.round(t * 330_000)),
        out_time_us: String(Math.round(t * 1e6)),
        dup_frames: "0",
        drop_frames: "0",
        speed: `${speed.toFixed(2)}x`,
        progress: end ? "end" : "continue",
      });
      if (end) {
        clearInterval(timer);
        timers.delete(jobId);
        h.onLog("[mock] done");
        h.onDone(true, 0);
      }
    }, 250);
    timers.set(jobId, { timer, h });
  },
  /** HDR10+ steps: fake progress, then a plausible result. */
  async hdr10plusCrop(stepId: string, commands: string[][], onProgress: (done: number, total?: number) => void) {
    await mockStep(stepId, commands.length, 600, onProgress);
    return { crop: { w: 3840, h: 1600, x: 0, y: 280 }, width: 3840, height: 2160, usable: commands.length - 2, sampled: commands.length, warning: null };
  },
  async hdr10plusAnalyse(stepId: string, total: number | undefined, onProgress: (done: number, total?: number) => void) {
    const frames = total ?? 300;
    await mockStep(stepId, frames, 3000, onProgress);
    return { frames, scenes: Math.max(1, Math.round(frames / 120)), width: 960, height: 400 };
  },
  /** The encode with the analysis riding on it: the analysis follows the encode's frames and ends with it. */
  async hdr10plusEncode(jobId: string, args: string[], total: number | undefined, h: JobHandlers, onProgress: (done: number, total?: number) => void) {
    return new Promise<{ frames: number; scenes: number; width: number; height: number }>((resolve, reject) => {
      let frames = 0;
      // the fake log puts every stream into one Output: leave out the y4m Output (the last -map on)
      void this.run(jobId, args.slice(0, args.lastIndexOf("-map")), {
        onLog: h.onLog,
        onProgress: (v) => {
          h.onProgress(v);
          frames = Number(v.frame) || frames;
          onProgress(frames, total);
        },
        onDone: (ok, code) => {
          h.onDone(ok, code);
          if (stoppedJobs.delete(jobId)) reject(new Error("cancelled"));
          else if (!ok) reject(new Error("the encode failed; see the log"));
          else resolve({ frames, scenes: Math.max(1, Math.round(frames / 120)), width: 960, height: 400 });
        },
      });
    });
  },
  async hdr10plusInject(stepId: string, onProgress: (done: number, total?: number) => void) {
    await mockStep(stepId, 300, 800, onProgress);
    return { frames: 300, metadata: 300, warning: null };
  },
  async cancel(jobId: string) {
    stepCancels.get(jobId)?.();
    const t = timers.get(jobId);
    if (!t) return;
    stoppedJobs.add(jobId);
    clearInterval(t.timer);
    timers.delete(jobId);
    t.h.onLog("[mock] stopped with q");
    // like the real "q": ffmpeg finalizes the file and exits normally
    t.h.onDone(true, 0);
  },
  async read(path: string) {
    const v = files.get(path) ?? localStorage.getItem(`mockfile:${path}`);
    if (v == null) throw new Error(`${path}: not found (mock)`);
    return v;
  },
  async write(path: string, contents: string) {
    files.set(path, contents);
    try {
      localStorage.setItem(`mockfile:${path}`, contents);
    } catch {
      /* storage unavailable */
    }
  },
};

const mockTokens = new Set<string>();
const mockAiCancels = new Map<string, () => void>();

/**
 * Answers for "Ask AI…". Words in the last question try the other paths: "question" (no command),
 * "wrong" (a bad command first, corrected when asked), "error" (HTTP 401), "slow" (30 s).
 */
function mockAi(protocol: AiProtocol, body?: string): { status: number; body: string } {
  if (!body) return { status: 200, body: JSON.stringify({ data: [{ id: "mock-large" }, { id: "mock-small" }] }) };
  const { messages } = JSON.parse(body) as { messages: { role: string; content: unknown }[] };
  const user = messages.filter((m) => m.role === "user").map((m) => String(m.content));
  const wish = user[user.length - 1].split("What I want: ").pop()!;
  const given = findCommand(user[0].split("What I want: ")[0]);
  const reply = (text: string) => ({
    status: 200,
    body: JSON.stringify(protocol === "anthropic" ? { content: [{ type: "text", text }], stop_reason: "end_turn" } : { choices: [{ message: { content: text }, finish_reason: "stop" }] }),
  });
  if (/error/.test(wish)) return { status: 401, body: JSON.stringify({ error: { message: "Invalid token (mock)" } }) };
  if (/question/.test(wish)) return reply("Should the audio stay as it is, or become stereo? (mock)");
  if (!given) return reply("This makes a small MP4. (mock)\n\n```\nffmpeg -i C:/videos/in.mkv -vf scale=1280:-2 -c:v libx264 -crf 23 -c:a aac out.mp4\n```");
  if (/wrong/.test(wish)) return reply("Here it is. (mock)\n\n```\nffmpeg -c:v libx264\n```");
  const crf = given.replace(/(-crf\S*) \S+/g, "$1 30");
  const changed = crf === given ? given.replace(/ -i /, " -ss 5 -i ") : crf;
  return reply(`${changed === crf ? "I raised the CRF to 30, so the file gets smaller." : "I skipped the first 5 seconds."} (mock)\n\n\`\`\`\n${changed}\n\`\`\``);
}

/** Fake "Output #0 ... Stream #0:0: Video: ..." stderr lines, from the -c:v / -c:a options and the last argument. */
function mockOutputLog(args: string[]): string[] {
  const codecOf = (enc: string) => (enc === "copy" ? "h264" : CAPS.encoders.find((e) => e.name === enc)?.codec ?? enc);
  const out = args[args.length - 1] ?? "out.mp4";
  const ext = out.split(".").pop() ?? "mp4";
  const lines = [`Output #0, ${EXT_FORMAT[ext.toLowerCase()] ?? ext}, to '${out}':`, "  Metadata:", "    encoder         : Lavf-mock"];
  let i = 0;
  for (let k = 0; k < args.length - 1; k++) {
    const a = args[k];
    if (/^-c:v(:|$)/.test(a)) lines.push(`  Stream #0:${i++}: Video: ${codecOf(args[k + 1])} (Main), yuv420p10le(tv, progressive), 1920x1080 [SAR 1:1 DAR 16:9], q=2-31, 25 fps, 1k tbn`);
    else if (/^-c:a(:|$)/.test(a)) lines.push(`  Stream #0:${i++}: Audio: ${codecOf(args[k + 1])}, 48000 Hz, stereo, fltp, 192 kb/s`);
    else if (/^-c:s(:|$)/.test(a)) lines.push(`  Stream #0:${i++}(eng): Subtitle: ${codecOf(args[k + 1])}`);
  }
  lines.push("Press [q] to stop, [?] for help");
  return lines;
}

const mockFrameCancels = new Map<string, () => void>();

async function mockFrame(args: string[]): Promise<Blob> {
  const fc = args[args.indexOf("-filter_complex") + 1] ?? "";
  const scale = /scale(?:_cuda)?=(\d+):(-?\d+)/.exec(args.includes("-filter_complex") ? fc : "");
  let w = 1920;
  let h = 1080;
  if (scale) {
    w = Number(scale[1]);
    h = Number(scale[2]) > 0 ? Number(scale[2]) : Math.round((1080 * w) / 1920 / 2) * 2;
  }
  const ss = args.includes("-ss") ? args[args.indexOf("-ss") + 1] : "0";
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const g = c.getContext("2d")!;
  const grad = g.createLinearGradient(0, 0, w, h);
  grad.addColorStop(0, "#1d3557");
  grad.addColorStop(0.5, "#457b9d");
  grad.addColorStop(1, "#e9c46a");
  g.fillStyle = grad;
  g.fillRect(0, 0, w, h);
  g.strokeStyle = "rgba(255,255,255,.25)";
  g.lineWidth = 1;
  const step = Math.max(8, Math.round(w / 32));
  for (let x = 0.5; x < w; x += step) g.strokeRect(x, -1, 0, h + 2);
  for (let y = 0.5; y < h; y += step) g.strokeRect(-1, y, w + 2, 0);
  // a few single-pixel dots to look at with zoom
  g.fillStyle = "#fff";
  for (let i = 0; i < 6; i++) g.fillRect(Math.round(w / 2) + i * 2, Math.round(h / 2), 1, 1);
  g.fillStyle = "#fff";
  g.font = `bold ${Math.max(12, Math.round(h / 12))}px sans-serif`;
  g.textBaseline = "top";
  g.fillText(`mock frame  ${w}×${h}`, step, step);
  g.font = `${Math.max(10, Math.round(h / 24))}px monospace`;
  g.fillText(`-ss ${ss}`, step, step + h / 8);
  g.fillText(fc ? fc.slice(0, 80) : "(no filters)", step, step + h / 8 + h / 18);
  return new Promise((resolve, reject) => c.toBlob((b) => (b ? resolve(b) : reject(new Error("toBlob failed"))), "image/png"));
}
