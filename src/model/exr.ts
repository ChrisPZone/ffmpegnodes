// EXR layers: which channel groups a file holds and whether ffmpeg's EXR decoder can read them
// with `-layer`. The channel names come from the file header (Rust `exr_channels`).

/** Channels of an EXR file, per part. ffmpeg decodes only the first part. */
export interface ExrHeader {
  parts: { name?: string | null; channels: string[] }[];
}

export interface ExrLayer {
  /** The `-layer` value; "" is the unprefixed R G B A channels. */
  name: string;
  /** Channel names without the layer prefix, in file order. */
  channels: string[];
  /** ffmpeg maps the layer to an image: R G B (or X Y Z, U V W) or Y (luma). */
  usable: boolean;
}

// ffmpeg's exr decoder: R/X/U → red, G/V → green, B/Z/W → blue, A → alpha, Y → luma (case-insensitive)
const RED = ["R", "X", "U"];
const GREEN = ["G", "V"];
const BLUE = ["B", "Z", "W"];

function usable(channels: string[]): boolean {
  const has = (set: string[]) => channels.some((c) => set.includes(c.toUpperCase()));
  return (has(RED) && has(GREEN) && has(BLUE)) || has(["Y"]);
}

/**
 * The layer to pick when the file has no readable unprefixed R G B A: the first one ffmpeg can
 * decode (Blender, for example, names its channels "Output.R" …). undefined = keep the default.
 */
export function autoExrLayer(layers: readonly ExrLayer[]): string | undefined {
  if (layers.some((l) => l.name === "" && l.usable)) return undefined;
  return layers.find((l) => l.usable)?.name;
}

/** Layers of a channel list: the prefix before the last "." groups the channels. */
export function exrLayers(channels: readonly string[]): ExrLayer[] {
  const byName = new Map<string, string[]>();
  for (const ch of channels) {
    const dot = ch.lastIndexOf(".");
    const layer = dot > 0 ? ch.slice(0, dot) : "";
    const list = byName.get(layer) ?? [];
    list.push(dot > 0 ? ch.slice(dot + 1) : ch);
    byName.set(layer, list);
  }
  const layers = [...byName].map(([name, chs]) => ({ name, channels: chs, usable: usable(chs) }));
  // the default layer first, the rest by name
  return layers.sort((a, b) => (a.name === "" ? -1 : b.name === "" ? 1 : a.name.localeCompare(b.name)));
}
