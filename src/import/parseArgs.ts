// ffmpeg argv → inputs, outputs and their raw options. Pure; what the options mean is decided
// in build.ts, which knows the probed streams.

export type NoteLevel = "info" | "warning" | "error";

export interface ImportNote {
  level: NoteLevel;
  text: string;
}

export interface RawOpt {
  /** Option name without the dash and the stream specifier ("b" for -b:v:0). */
  name: string;
  /** Stream specifier after the first ":" ("v:0"), "" when there is none. */
  spec: string;
  /** undefined for boolean options (-an, -shortest). */
  value?: string;
  /** As written, for notes ("-b:v:0"). */
  flag: string;
}

export interface ParsedFile {
  path: string;
  opts: RawOpt[];
}

export interface ParsedCommand {
  inputs: ParsedFile[];
  outputs: ParsedFile[];
  /** -filter_complex / -lavfi values, in order. */
  filterComplex: string[];
  /** -y: true, -n: false, neither: undefined. */
  overwrite?: boolean;
  /** Named devices of -init_hw_device ("vulkan=vk:1" → vk: { type: "vulkan", device: "1" }). */
  hwDevices: Record<string, { type: string; device: string }>;
  notes: ImportNote[];
}

/** Options that take no value. */
const BOOLEAN = new Set([
  "y", "n", "an", "vn", "sn", "dn", "shortest", "hide_banner", "nostdin", "stdin", "stats", "nostats", "benchmark", "benchmark_all",
  "re", "copyts", "start_at_zero", "accurate_seek", "noaccurate_seek", "autorotate", "noautorotate", "autoscale", "noautoscale",
  "ignore_unknown", "copy_unknown", "xerror", "report", "debug_ts", "dump", "hex", "vstats", "psnr", "fix_sub_duration",
  "ignore_chapters", "print_graphs", "nohide_banner", "nocopyts",
]);

/** Options about the whole run, not one file; they may appear anywhere. */
const GLOBAL_SILENT = new Set([
  "hide_banner", "nohide_banner", "nostdin", "stdin", "stats", "nostats", "v", "loglevel", "progress", "benchmark", "benchmark_all",
  "stats_period", "report", "print_graphs",
]);
const GLOBAL_NOTED = new Set(["filter_complex_threads", "filter_threads", "max_error_rate", "abort_on", "xerror", "sdp_file", "vstats", "vstats_file", "debug_ts", "dump", "hex"]);

/** Old option names → [name, spec]. */
const ALIASES: Record<string, [string, string]> = {
  vcodec: ["c", "v"],
  acodec: ["c", "a"],
  scodec: ["c", "s"],
  dcodec: ["c", "d"],
  codec: ["c", ""],
  vf: ["filter", "v"],
  af: ["filter", "a"],
  vframes: ["frames", "v"],
  aframes: ["frames", "a"],
  dframes: ["frames", "d"],
  vb: ["b", "v"],
  ab: ["b", "a"],
  qscale: ["q", ""],
  vtag: ["tag", "v"],
  atag: ["tag", "a"],
  stag: ["tag", "s"],
};

function splitFlag(arg: string): { name: string; spec: string } {
  const body = arg.slice(1);
  const k = body.indexOf(":");
  const name = k < 0 ? body : body.slice(0, k);
  const spec = k < 0 ? "" : body.slice(k + 1);
  const alias = ALIASES[name];
  if (alias) return { name: alias[0], spec: [alias[1], spec].filter(Boolean).join(":") };
  return { name, spec };
}

const isOption = (a: string) => a.length > 1 && a.startsWith("-") && !/^-\d/.test(a);

export function parseArgs(argv: string[]): ParsedCommand {
  const cmd: ParsedCommand = { inputs: [], outputs: [], filterComplex: [], hwDevices: {}, notes: [] };
  let pending: RawOpt[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!isOption(a)) {
      cmd.outputs.push({ path: a, opts: pending });
      pending = [];
      continue;
    }
    const { name, spec } = splitFlag(a);
    if (name === "h" || name === "help" || name === "version" || name.startsWith("-")) {
      throw new Error(`${a} doesn't produce a file; paste a command that encodes.`);
    }
    const takesValue = !BOOLEAN.has(name);
    const value = takesValue ? argv[i + 1] : undefined;
    if (takesValue) {
      if (value === undefined) throw new Error(`${a} needs a value.`);
      i++;
    }
    if (name === "y" || name === "n") {
      cmd.overwrite = name === "y";
      continue;
    }
    if (GLOBAL_SILENT.has(name)) continue;
    // devices for uploads: ffmpegnodes adds them where the graph needs them
    if (name === "init_hw_device") {
      const m = /^(\w+)(?:=(\w+))?(?::([^,@]*))?/.exec(value!);
      if (m?.[2]) cmd.hwDevices[m[2]] = { type: m[1], device: m[3] ?? "" };
      continue;
    }
    if (name === "filter_hw_device") continue;
    if (GLOBAL_NOTED.has(name)) {
      cmd.notes.push({ level: "warning", text: `${a} is not imported.` });
      continue;
    }
    if (name === "filter_complex" || name === "lavfi") {
      cmd.filterComplex.push(value!);
      continue;
    }
    if (name === "filter_complex_script" || name === "filter_script" || name === "/filter_complex") {
      throw new Error(`${a} reads the filtergraph from a file; paste it with -filter_complex instead.`);
    }
    if (name === "i") {
      cmd.inputs.push({ path: value!, opts: pending });
      pending = [];
      continue;
    }
    pending.push({ name, spec, value, flag: a });
  }
  if (pending.length) {
    cmd.notes.push({ level: "warning", text: `Options after the last output are ignored: ${pending.map((o) => o.flag).join(" ")}` });
  }
  if (!cmd.inputs.length) throw new Error("The command has no input (-i).");
  if (!cmd.outputs.length) throw new Error("The command has no output file.");
  return cmd;
}
