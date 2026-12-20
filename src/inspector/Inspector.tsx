import { useEffect, useRef, useState, type ReactNode } from "react";
import { BatchSection } from "./BatchSection";
import { MediaBadge } from "../nodes/ui/MediaBadge";
import { exrChannels, OUTPUT_FILTERS, pickFolder, pickOpenFile, pickSaveFile } from "../ipc/ffmpeg";
import { autoExrLayer, exrLayers, type ExrHeader } from "../model/exr";
import { describeFormat, formatFromStream } from "../model/format";
import { apiLabel, encoderOnGpuFrames, gpuResidency, isGpuEncoder, upstreamInput, type HwApi } from "../model/hw";
import { encodersUsing, paramsNodeOf, PARAMS_PAD, resolveEncoder } from "../model/encoders";
import type { AutoName, EncoderNodeData, EncoderParamsNodeData, FilterNodeData, GNode, Hdr10PlusNodeData, InputNodeData, InputOptions, Media, MuxerNodeData, MuxSlot, NodeData, ParamDef, ParamValues, PreviewNodeData, SelectorNodeData } from "../model/types";
import { channelsName, describePick, rankStreams, selectorPick, streamBitrate } from "../model/selectors";
import { openPreview, renderPreview, usePreviews } from "../ui/previews";
import { PreviewTimeInput, previewTimeHelp } from "../ui/PreviewDialog";
import { defaultFlavor, formatCommand } from "../serializer/shellQuote";
import { CopyButton } from "../ui/CopyButton";
import { DEFAULT_AUTO_NAME, encoderDefaults, findPad, newEncoderParamsData, nodeTitle, slotSource } from "../nodes/defs";
import { dateSourcePath, outputPath } from "../model/outputName";
import { writesPartFile } from "../model/partFile";
import { ENCODERS, encoderParamDocRef, getEncoderSchema, isParamChanged, isParamVisible, withDefaults, type EncoderParamDef } from "../nodes/defs/encoders";
import { LETTERBOX_SIDES, paramDocRef } from "../nodes/defs/filters";
import { filterDefOf } from "../nodes/defs/generic";
import { LETTERBOX_ID } from "../model/letterbox";
import { scanSequence, useGraph } from "../store/graph";
import { extOf, frameFile, isImageFile, isSequencePattern, splitPath, toFramePattern, type SequenceInfo } from "../model/sequence";
import { useDerived } from "../ui/derived";
import { COMMON_FORMATS, EXT_FORMAT, isMp4Family, resolveFormat } from "../validation/compat";
import { INPUT_DOC_DEMUXER, INPUT_DOC_OPTIONS } from "../docs/inputOptions";
import { CliOptionHelp, EncoderHelpContent, EncoderOptionHelp, FilterHelpContent, HelpButton, OptionHelp } from "./HelpPopover";
import { CommitText, Field, GpuSelect, KVTable, ParamField, Section, Toggle } from "./widgets";

export function Inspector() {
  const selectedId = useGraph((s) => s.selectedId);
  const node = useGraph((s) => s.nodes.find((n) => n.id === selectedId));
  const { byNode } = useDerived();
  const applyFix = useGraph((s) => s.applyFix);
  if (!node) {
    return (
      <aside className="inspector">
        <div className="empty">
          <h3>Inspector</h3>
          <p>Select a node to edit its settings.</p>
          <p className="muted">Wire <b>frames</b> (round pads) through filters into encoders, and <b>packets</b> (square pads) into an Output. Packets straight from an Input are a stream copy.</p>
        </div>
      </aside>
    );
  }
  const diags = byNode.get(node.id) ?? [];
  return (
    <aside className="inspector">
      <div className="inspector-title">
        <h3>{nodeTitle(node.data)}</h3>
        <DuplicateButton id={node.id} />
      </div>
      {diags.length > 0 && (
        <ul className="diag-list">
          {diags.map((d, i) => (
            <li key={i} className={`diag ${d.severity}`}>
              {d.message}
              {d.fix && (
                <button className="small" onClick={() => applyFix(d.fix!)}>
                  {d.fix.label}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {/* keyed: panels pick their open state per node */}
      <NodeInspector key={node.id} id={node.id} data={node.data} />
    </aside>
  );
}

function DuplicateButton({ id }: { id: string }) {
  const duplicate = useGraph((s) => s.duplicate);
  return (
    <button className="small" title="Duplicate this node with all its settings (Ctrl+D). Ctrl+Shift+D also copies the wires feeding it." onClick={() => duplicate({ ids: [id] })}>
      Duplicate
    </button>
  );
}

function NodeInspector({ id, data }: { id: string; data: NodeData }) {
  switch (data.kind) {
    case "input":
      return <InputInspector id={id} d={data} />;
    case "filter":
      return <FilterInspector id={id} d={data} />;
    case "encparams":
      return <EncoderParamsInspector id={id} d={data} />;
    case "encoder":
      return <EncoderInspector id={id} d={data} />;
    case "muxer":
      return <MuxerInspector id={id} d={data} />;
    case "preview":
      return <PreviewInspector id={id} d={data} />;
    case "hdr10plus":
      return <Hdr10PlusInspector id={id} d={data} />;
    case "selector":
      return <SelectorInspector id={id} d={data} />;
  }
}

function useUpdate<D extends NodeData>(id: string) {
  const updateData = useGraph((s) => s.updateData);
  return (patch: Partial<D>) => updateData(id, patch as Partial<NodeData>);
}

// ---------------------------------------------------------------- input

const HWACCELS = ["", "auto", "cuda", "qsv", "d3d11va", "dxva2", "videotoolbox", "vaapi", "vulkan"];

/** "?" for an Input setting, showing the docs of the ffmpeg option behind it. */
function inputHelp(k: keyof InputOptions) {
  const option = INPUT_DOC_OPTIONS[k];
  return option && <HelpButton label={`Help for -${option}`}>{() => <CliOptionHelp option={option} demuxer={INPUT_DOC_DEMUXER[k]} />}</HelpButton>;
}

/** "1001–1240 · 238 files · 2 missing (1100, 1101)" */
function describeSequence(s: SequenceInfo): string {
  const missing = s.missingCount
    ? ` · ${s.missingCount} missing (${s.missing.join(", ")}${s.missingCount > s.missing.length ? ", …" : ""})`
    : "";
  return `${s.first}–${s.last} · ${s.count} files${missing}`;
}

/**
 * EXR layer picker. The layers come from the file header (for a sequence, its first frame);
 * ffmpeg decodes only the first part of a multi-part file. When the file has no readable
 * default layer, the first readable one is picked once per file.
 */
function ExrLayerField({ d, onChange }: { d: InputNodeData; onChange: (layer: string) => void }) {
  const first = d.sequence?.first ?? (Number(d.options.start_number) || 0);
  const file = isSequencePattern(d.path) ? frameFile(d.path.trim(), first) : d.path.trim();
  const [read, setRead] = useState<{ file: string; header?: ExrHeader; error?: string }>();
  useEffect(() => {
    let live = true;
    exrChannels(file).then(
      (header) => live && setRead({ file, header }),
      (e) => live && setRead({ file, error: String(e) }),
    );
    return () => {
      live = false;
    };
  }, [file]);

  const cur = read?.file === file ? read : undefined;
  const parts = cur?.header?.parts ?? [];
  const layers = exrLayers(parts[0]?.channels ?? []);
  const value = d.options.exr_layer;
  const picked = layers.find((l) => l.name === value);
  const autoFor = useRef("");
  const auto = cur?.header ? autoExrLayer(layers) : undefined;
  useEffect(() => {
    if (!cur?.header || autoFor.current === file) return;
    autoFor.current = file;
    if (!value && auto) onChange(auto);
  }, [cur, file, value, auto, onChange]);
  const label = (name: string, chs: string[]) => `${name || "Default"} (${chs.join(" ")})`;
  return (
    <>
      <Field label="Layer" hint="Channels to read (-layer)">
        <select value={value} onChange={(e) => onChange(e.target.value)} disabled={!cur?.header && !value}>
          {!layers.some((l) => l.name === "") && <option value="">Default (R G B A{cur?.header ? ", not in this file" : ""})</option>}
          {layers.map((l) => (
            <option key={l.name} value={l.name} disabled={!l.usable && l.name !== value}>
              {label(l.name, l.channels)}
              {l.usable ? "" : " · can't decode"}
            </option>
          ))}
          {value && cur?.header && !picked && <option value={value}>{value} (not in this file)</option>}
          {value && !cur?.header && <option value={value}>{value}</option>}
        </select>
      </Field>
      {!cur && <p className="muted small">Reading the EXR header…</p>}
      {cur?.error && <p className="small error-text">{cur.error}</p>}
      {picked && !picked.usable && <p className="small warning-text">ffmpeg needs R G B (or X Y Z) or Y channels in a layer.</p>}
      {parts.length > 1 && (
        <p className="muted small">
          Multi-part file: ffmpeg reads only the first part{parts[0].name ? ` (${parts[0].name})` : ""}. Not readable: {parts.slice(1).map((p, i) => p.name || `part ${i + 1}`).join(", ")}.
        </p>
      )}
    </>
  );
}

function InputInspector({ id, d }: { id: string; d: InputNodeData }) {
  const update = useUpdate<InputNodeData>(id);
  const updateData = useGraph((s) => s.updateData);
  const probeInput = useGraph((s) => s.probeInput);
  // a numbered image file was picked: offer to read the whole sequence instead
  const [offer, setOffer] = useState<{ path: string; seq: SequenceInfo } | null>(null);
  const [scanError, setScanError] = useState<string>();

  /** Stores the sequence a pattern path names, filling in the start number when it is empty. */
  const rescan = async (path: string) => {
    let seq: SequenceInfo | null = null;
    let err: string | undefined;
    try {
      seq = await scanSequence(path);
      if (!seq) err = "No matching files found.";
    } catch (e) {
      err = String(e);
    }
    setScanError(err);
    updateData(id, (x) =>
      x.kind === "input" && x.path.trim() === path.trim()
        ? { ...x, sequence: seq ?? undefined, options: seq && !x.options.start_number.trim() ? { ...x.options, start_number: String(seq.first) } : x.options }
        : x,
      { history: false },
    );
  };

  const setPath = async (path: string) => {
    update({ path, sequence: undefined });
    setOffer(null);
    setScanError(undefined);
    if (isSequencePattern(path)) {
      await rescan(path);
      void probeInput(id);
      return;
    }
    void probeInput(id);
    if (!isImageFile(path)) return;
    try {
      const seq = await scanSequence(path);
      if (seq) setOffer({ path, seq });
    } catch {
      /* folder not readable: treat it as a single image */
    }
  };

  const applySequence = (o: { path: string; seq: SequenceInfo }) => {
    setOffer(null);
    update({ path: splitPath(o.path).dir + o.seq.pattern, sequence: o.seq, options: { ...d.options, start_number: String(o.seq.first) } });
    void probeInput(id);
  };

  const setOpt = (k: keyof InputOptions, v: string) => update({ options: { ...d.options, [k]: v } });
  /** For options ffprobe also gets: probe again so the streams match what ffmpeg will read. */
  const setProbedOpt = (k: keyof InputOptions, v: string) => {
    setOpt(k, v);
    if (d.path.trim()) void probeInput(id);
  };
  const isSeq = isSequencePattern(d.path);
  /** Input options are text; empty is ffmpeg's default. */
  const set = (k: keyof InputOptions) => !!d.options[k]?.trim();
  const seqOpts = (["framerate", "start_number", "start_number_range", "pattern_type", "loop"] as const).some(set);
  const decodeOpts = (["ss", "t", "hwaccel", "hwaccel_device", "threads", "r"] as const).some(set) || d.options.gpuFrames === "off";
  return (
    <>
      <Section title="File">
        <Field label="Path">
          <CommitText value={d.path} onCommit={(p) => void setPath(p)} placeholder="/path/to/input.mkv" />
        </Field>
        <div className="row">
          <button onClick={async () => { const p = await pickOpenFile(); if (p) void setPath(p); }}>Browse…</button>
          <button disabled={!d.path} onClick={() => void probeInput(id)}>Re-probe</button>
        </div>
        {offer && offer.path === d.path && (
          <div className="seq-offer">
            <p>
              Image sequence? <code>{offer.seq.pattern}</code>
              <br />
              <span className="muted small">{describeSequence(offer.seq)}</span>
            </p>
            <div className="row">
              <button className="primary" onClick={() => applySequence(offer)}>Use sequence</button>
              <button onClick={() => setOffer(null)}>Single image</button>
            </div>
          </div>
        )}
        {d.probing && <p className="muted">Probing…</p>}
      </Section>
      <BatchSection id={id} d={d} setPath={(p) => void setPath(p)} />
      {(isSeq || seqOpts || isImageFile(d.path)) && (
        <Section title="Image sequence" collapsed={!isSeq} changed={seqOpts}>
          {isSeq && (
            <div className="row">
              <span className={`small ${d.sequence?.missingCount ? "warning-text" : "muted"}`}>
                {d.sequence ? describeSequence(d.sequence) : (scanError ?? "Range not checked.")}
              </span>
              <span className="spacer" />
              <button className="small" onClick={() => void rescan(d.path)}>Rescan</button>
            </div>
          )}
          <Field label="Frame rate (-framerate)" help={inputHelp("framerate")} changed={set("framerate")}>
            <CommitText value={d.options.framerate} onCommit={(v) => setProbedOpt("framerate", v)} placeholder="25" />
          </Field>
          <Field label="Start number" hint="Number of the first file" help={inputHelp("start_number")} changed={set("start_number")}>
            <CommitText value={d.options.start_number} onCommit={(v) => setProbedOpt("start_number", v)} placeholder="0" />
          </Field>
          <Field label="Start number range" hint="How many numbers to try when looking for the first file" help={inputHelp("start_number_range")} changed={set("start_number_range")}>
            <CommitText value={d.options.start_number_range} onCommit={(v) => setProbedOpt("start_number_range", v)} placeholder="5" />
          </Field>
          <Field label="Pattern type" hint="glob needs an ffmpeg built with glob support (most Windows builds lack it)" help={inputHelp("pattern_type")} changed={set("pattern_type")}>
            <select value={d.options.pattern_type} onChange={(e) => setProbedOpt("pattern_type", e.target.value)}>
              <option value="">Default</option>
              <option value="sequence">sequence (%04d)</option>
              <option value="glob">glob (*.png)</option>
              <option value="none">none (one file)</option>
            </select>
          </Field>
          <Field label="Loop" hint="Repeats the images forever: set a duration (-t) or end the output with the shortest stream" help={inputHelp("loop")} changed={set("loop")}>
            <select value={d.options.loop} onChange={(e) => setProbedOpt("loop", e.target.value)}>
              <option value="">Off</option>
              <option value="1">On</option>
            </select>
          </Field>
        </Section>
      )}
      {extOf(d.path) === "exr" && (
        <Section title="EXR">
          <ExrLayerField d={d} onChange={(v) => setProbedOpt("exr_layer", v)} />
        </Section>
      )}
      <Section title="Seek / trim / decoder" collapsed changed={decodeOpts}>
        <Field label="Start (-ss)" hint="Input seek, e.g. 00:01:30 or 90" help={inputHelp("ss")} changed={set("ss")}>
          <input type="text" value={d.options.ss} onChange={(e) => setOpt("ss", e.target.value)} />
        </Field>
        <Field label="Duration (-t)" help={inputHelp("t")} changed={set("t")}>
          <input type="text" value={d.options.t} onChange={(e) => setOpt("t", e.target.value)} />
        </Field>
        <Field label="HW decode (-hwaccel)" help={inputHelp("hwaccel")} changed={set("hwaccel")}>
          <select value={d.options.hwaccel} onChange={(e) => setOpt("hwaccel", e.target.value)}>
            {HWACCELS.map((h) => (
              <option key={h} value={h}>{h || "none (software)"}</option>
            ))}
          </select>
        </Field>
        {(d.options.hwaccel === "cuda" || d.options.hwaccel === "vulkan") && <GpuInputOptions id={id} d={d} api={d.options.hwaccel} setOpt={setOpt} />}
        {d.options.hwaccel && d.options.hwaccel !== "cuda" && d.options.hwaccel !== "vulkan" && d.options.hwaccel !== "auto" && (
          <Field label="Device (-hwaccel_device)" hint="Leave empty for the system default" help={inputHelp("hwaccel_device")} changed={set("hwaccel_device")}>
            <input
              type="text"
              value={d.options.hwaccel_device}
              onChange={(e) => setOpt("hwaccel_device", e.target.value)}
              placeholder={d.options.hwaccel === "vaapi" ? "/dev/dri/renderD128" : "adapter index, e.g. 1"}
            />
          </Field>
        )}
        <Field label="Decoder threads" help={inputHelp("threads")} changed={set("threads")}>
          <input type="text" value={d.options.threads} onChange={(e) => setOpt("threads", e.target.value)} placeholder="auto" />
        </Field>
        <Field label="Force frame rate (-r)" help={inputHelp("r")} changed={set("r")}>
          <input type="text" value={d.options.r} onChange={(e) => setOpt("r", e.target.value)} placeholder="from file" />
        </Field>
      </Section>
      {d.probe && (
        <Section title="Streams">
          <p className="muted small">
            {d.probe.format.format_name} · {d.probe.format.duration ? `${Number(d.probe.format.duration).toFixed(2)} s` : "duration unknown"}
            {d.probe.format.bit_rate ? ` · ${Math.round(Number(d.probe.format.bit_rate) / 1000)} kb/s` : ""}
          </p>
          <table className="streams">
            <tbody>
              {d.probe.streams.map((s) => (
                <tr key={s.index}>
                  <td>#{s.index}</td>
                  <td><MediaBadge media={s.codec_type} /></td>
                  <td>{s.codec_name}{s.profile ? ` (${s.profile})` : ""}</td>
                  <td>{describeFormat(formatFromStream(s))}</td>
                  <td className="num">{streamBitrate(s) ? `${Math.round(streamBitrate(s) / 1000)} kb/s` : ""}</td>
                  <td title="Language">{s.tags?.language ?? ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Section>
      )}
    </>
  );
}

function GpuInputOptions({ id, d, api, setOpt }: { id: string; d: InputNodeData; api: HwApi; setOpt: (k: keyof InputOptions, v: string) => void }) {
  const nodes = useGraph((s) => s.nodes);
  const edges = useGraph((s) => s.edges);
  const r = gpuResidency({ nodes, edges }).get(id);
  let explain: ReactNode;
  if (d.options.gpuFrames === "off") explain = "Decoded frames are copied to system memory.";
  else if (r?.resident) explain = <>✓ Frames stay on the GPU{r.consumers.length ? ` (used by ${r.consumers.join(", ")})` : ""}.</>;
  else if (r?.blocker)
    explain = (
      <>
        Frames are copied to system memory because <b>{r.blocker.label}</b> ({r.blocker.reason}) uses them.
        {r.blocker.reason === "CPU filter" && ` Use GPU filters such as Scale (${apiLabel(api)}) to keep them on the GPU.`}
      </>
    );
  else explain = api === "cuda" ? "Connect a video stream to an nvenc encoder to keep frames on the GPU." : "Connect a video stream to a Vulkan filter or encoder to keep frames on the GPU.";
  return (
    <>
      <GpuSelect
        label="GPU (-hwaccel_device)"
        value={d.options.hwaccel_device}
        onChange={(v) => setOpt("hwaccel_device", v)}
        help={inputHelp("hwaccel_device")}
        vulkan={api === "vulkan"}
        hint={api === "vulkan" ? "Vulkan numbers GPUs in its own order" : undefined}
      />
      <Field label="Keep frames on GPU" changed={d.options.gpuFrames === "off"} hint={`Auto adds -hwaccel_output_format ${api} when every consumer of the decoded video runs on the GPU`}>
        <select value={d.options.gpuFrames} onChange={(e) => setOpt("gpuFrames", e.target.value)}>
          <option value="auto">Auto</option>
          <option value="off">Off</option>
        </select>
      </Field>
      <p className="muted small">{explain}</p>
    </>
  );
}

/** nvenc's GPU option: locked to the Input's GPU when frames arrive in GPU memory. */
/** GPU picker of a parameters node; hidden when all its nvenc encoders get GPU frames anyway. */
function EncoderGpuField({ paramsId, value, onChange, help }: { paramsId: string; value: string; onChange: (v: string) => void; help?: ReactNode }) {
  const nodes = useGraph((s) => s.nodes);
  const edges = useGraph((s) => s.edges);
  const gpus = useGraph((s) => s.gpus);
  const g = { nodes, edges } as { nodes: GNode[]; edges: typeof edges };
  const users = encodersUsing(g, paramsId);
  const res = gpuResidency(g);
  if (users.length && users.every((u) => encoderOnGpuFrames(g, res, u.id))) {
    const inp = upstreamInput(g, users[0].id);
    const dev = inp?.data.options.hwaccel_device || "";
    const name = gpus?.find((x) => String(x.index) === (dev || "0"))?.name;
    return (
      <Field label="GPU" hint="nvenc encodes on the GPU that already holds the frames" help={help}>
        <span className="muted small">
          Follows the Input's GPU ({dev || "default"}{name ? `: ${name}` : ""})
        </span>
      </Field>
    );
  }
  return <GpuSelect label="GPU (-gpu)" value={value} onChange={onChange} hint="Which NVIDIA GPU encodes" help={help} />;
}

// ---------------------------------------------------------------- filter

function FilterInspector({ id, d }: { id: string; d: FilterNodeData }) {
  const update = useUpdate<FilterNodeData>(id);
  const [optQuery, setOptQuery] = useState("");
  const def = filterDefOf(d);
  if (!def) return <p className="error-text">Unknown filter {d.defId}</p>;
  const binary = d.generic?.help?.options;
  const field = (p: (typeof def.params)[number]) => {
    const ref = paramDocRef(def, p);
    const option = ref?.option;
    const help = ref && (option
      ? <HelpButton label={`Help for ${option}`}>{() => <OptionHelp filter={ref.filter} option={option} binary={binary?.find((o) => o.name === p.name)} />}</HelpButton>
      : <HelpButton label={`Help for the ${ref.filter} filter`}>{() => <FilterHelpContent filter={ref.filter} fallback={def.description} />}</HelpButton>);
    return <ParamField key={p.name} def={p} value={d.params[p.name]} onChange={(v) => update({ params: { ...d.params, [p.name]: v } })} help={help} />;
  };
  const filterHelp = (name: string) => <HelpButton label={`Help for the ${name} filter`}>{() => <FilterHelpContent filter={name} fallback={def.description} />}</HelpButton>;
  const visible = def.params.filter((p) => isParamVisible(p, d.params));
  const changed = (p: (typeof def.params)[number]) => isParamChanged(p, d.params[p.name]);
  if (d.defId === LETTERBOX_ID) {
    const sides = new Set<string>(LETTERBOX_SIDES.flatMap(([side, use]) => [side, use]));
    const settings = visible.filter((p) => !sides.has(p.name));
    return <LetterboxInspector id={id} d={d} fields={settings.map(field)} settingsChanged={settings.some(changed)} />;
  }
  if (!d.generic) {
    return (
      <Section title={`${def.ffName} options`} help={filterHelp(def.ffName)} changed={visible.some(changed)}>
        <p className="muted small">{def.description}</p>
        {visible.map(field)}
      </Section>
    );
  }
  // generic node: options read from ffmpeg, pad settings and raw text apart
  const g = d.generic;
  const options = visible.filter((p) => !p.ui && p.name !== "enable");
  const q = optQuery.trim().toLowerCase();
  const shown = q ? options.filter((p) => p.name.toLowerCase().includes(q) || (p.description ?? "").toLowerCase().includes(q)) : options;
  const padParams = visible.filter((p) => p.ui && p.name !== "_raw");
  const advanced = visible.filter((p) => p.name === "enable" || p.name === "_raw");
  return (
    <>
      <Section title={`${g.name} options`} help={filterHelp(g.name)} changed={options.some(changed)}>
        <p className="muted small">{def.description}</p>
        {!g.help && !g.error && <p className="muted small">Reading options from ffmpeg…</p>}
        {g.error && <p className="error-text small">{g.error}</p>}
        {g.help && !options.length && <p className="muted small">This filter has no options.</p>}
        {options.length > 10 && (
          <input className="palette-search" type="search" placeholder={`Filter ${options.length} options…`} value={optQuery} onChange={(e) => setOptQuery(e.target.value)} />
        )}
        {shown.map(field)}
        {options.some(changed) && (
          <button className="small" onClick={() => update({ params: Object.fromEntries(Object.entries(d.params).filter(([k]) => !options.some((p) => p.name === k))) })}>
            Reset options to ffmpeg defaults
          </button>
        )}
      </Section>
      {padParams.length > 0 && <Section title="Pads" changed={padParams.some(changed)}>{padParams.map(field)}</Section>}
      <Section title="Advanced" collapsed changed={advanced.some(changed)}>{advanced.map(field)}</Section>
    </>
  );
}

function LetterboxInspector({ id, d, fields, settingsChanged }: { id: string; d: FilterNodeData; fields: ReactNode[]; settingsChanged: boolean }) {
  const detect = useGraph((s) => s.detectLetterbox);
  const update = useUpdate<FilterNodeData>(id);
  const st = d.letterbox;
  const base = (p: string) => p.split(/[\\/]/).pop() ?? p;
  const set = (values: ParamValues) => update({ params: { ...d.params, ...values } });
  const measured = st?.width ? `${st.width}×${st.height}` : `${st?.height}-line`;
  return (
    <>
      <Section title="Black bars">
        <p className="muted small">Grabs frames spread over the Input file, finds where the picture is, and crops the black bars on the ticked sides.</p>
        <div className="row">
          <button
            onClick={() => {
              useGraph.getState().recordStep();
              void detect(id);
            }}
            disabled={st?.running}
          >
            {st?.running ? "Detecting…" : st?.path ? "Detect again" : "Detect"}
          </button>
        </div>
        {st?.path && !st.running && (
          <p className="muted small">
            {base(st.path)}: {st.usable} of {st.sampled} frames usable, measured on {measured} frames.
          </p>
        )}
        {st?.warning && <p className="warning-text small">{st.warning}</p>}
        {st?.error && <p className="error-text small">{st.error}</p>}
        {LETTERBOX_SIDES.map(([side, use, label]) => {
          const on = d.params[use] !== false;
          const value = Number(d.params[side]) || 0;
          return (
            <Field key={side} label={`${label} (px)`} changed={!on || value !== 0}>
              <span className="lb-side" title={`Detect and crop the ${side} bar`}>
                <input type="checkbox" aria-label={`Crop ${side}`} checked={on} onChange={(e) => set({ [use]: e.target.checked })} />
                <input
                  type="number"
                  min={0}
                  step={2}
                  aria-label={`${label} bar in pixels`}
                  disabled={!on}
                  value={String(value)}
                  onChange={(e) => e.target.value !== "" && set({ [side]: Math.max(0, Math.round(Number(e.target.value))) })}
                />
              </span>
            </Field>
          );
        })}
      </Section>
      <Section title="Detection settings" collapsed changed={settingsChanged}>{fields}</Section>
    </>
  );
}

// ---------------------------------------------------------------- encoder

/** An encoder only shows the settings it receives; they are edited on the parameters node. */
function EncoderInspector({ id, d }: { id: string; d: EncoderNodeData }) {
  const nodes = useGraph((s) => s.nodes) as GNode[];
  const edges = useGraph((s) => s.edges);
  const select = useGraph((s) => s.select);
  const duplicate = useGraph((s) => s.duplicate);
  const addNode = useGraph((s) => s.addNode);
  const onConnect = useGraph((s) => s.onConnect);
  const g = { nodes, edges };
  const self = nodes.find((n) => n.id === id) as GNode<EncoderNodeData>;
  const p = paramsNodeOf(g, id);
  const users = p ? encodersUsing(g, p.id).length : 0;
  const media = `${d.media[0].toUpperCase()}${d.media.slice(1)}`;
  const wire = (paramsId: string) => onConnect({ source: paramsId, sourceHandle: PARAMS_PAD, target: id, targetHandle: PARAMS_PAD });
  if (!p) {
    return (
      <Section title="Parameters">
        <p className="muted small">This encoder has no settings of its own. Connect {media} Encoder Parameters to its top pad, or:</p>
        <button
          onClick={() => {
            const pid = addNode(newEncoderParamsData(d.media), { x: self.position.x - 250, y: self.position.y - 60 }, { withParams: false });
            wire(pid);
          }}
        >
          Add parameters
        </button>
      </Section>
    );
  }
  const r = resolveEncoder(g, self);
  const schema = getEncoderSchema(r.codec, r.media);
  const summary = schema.summary?.(withDefaults(schema, r.params));
  return (
    <Section title="Parameters">
      <p className="muted small">
        Settings come from the connected parameters node{users > 1 ? `, shared with ${users - 1} other encoder${users > 2 ? "s" : ""}` : ""}.
      </p>
      <Field label="Encoder">
        <b>{r.codec}</b>
      </Field>
      {summary && (
        <Field label={d.media === "video" ? "Quality" : "Bitrate"}>
          <b>{summary}</b>
        </Field>
      )}
      <div className="row">
        <button onClick={() => select(p.id)}>Edit parameters</button>
        {users > 1 && (
          <button
            title="Copy the shared parameters into a new node used only by this encoder"
            onClick={() => {
              const [copy] = duplicate({ ids: [p.id] });
              if (copy) wire(copy);
            }}
          >
            Use own copy
          </button>
        )}
      </div>
    </Section>
  );
}

/** Preset groups of the encoder picker; the option text keeps the full name, which a closed select shows alone. */
const ENCODER_GROUPS: { label: string; has: (codec: string) => boolean }[] = [
  { label: "CPU", has: (c) => !/_(nvenc|vulkan)$/.test(c) },
  { label: "NVIDIA NVENC", has: (c) => /_nvenc$/.test(c) },
  { label: "Vulkan", has: (c) => /_vulkan$/.test(c) },
];

function EncoderParamsInspector({ id, d }: { id: string; d: EncoderParamsNodeData }) {
  const update = useUpdate<EncoderParamsNodeData>(id);
  const users = useGraph((s) => encodersUsing(s as unknown as { nodes: GNode[]; edges: typeof s.edges }, id).length);
  const caps = useGraph((s) => s.caps);
  const schema = getEncoderSchema(d.codec, d.media);
  const available = new Set(caps?.encoders.filter((e) => e.media === d.media).map((e) => e.name) ?? []);
  // hardware encoders only when this ffmpeg has them (keep the current one visible regardless)
  const known = ENCODERS.filter((e) => e.media === d.media && !e.image && (!e.hardware || available.has(e.codec) || e.codec === d.codec));
  const images = ENCODERS.filter((e) => e.media === d.media && e.image);
  const others = [...available].filter((n) => !ENCODERS.some((k) => k.codec === n)).sort();

  const setCodec = (codec: string) => {
    const defaults = encoderDefaults(codec, d.media);
    const defs = new Map(getEncoderSchema(codec, d.media).params.map((p) => [p.name, p]));
    const oldDefs = new Map(schema.params.map((p) => [p.name, p]));
    // keep values for options both codecs share (bitrate, sample rate, ...) when still valid;
    // numbers only on the same scale (x264's CRF 0–51 is not SVT-AV1's 0–63)
    const keep = (k: string, v: unknown) => {
      const old = d.params[k];
      if (!(k in d.params) || typeof old !== typeof v) return false;
      const def = defs.get(k);
      const was = oldDefs.get(k);
      if (typeof v === "number" && (def?.min !== was?.min || def?.max !== was?.max)) return false;
      return def?.type !== "enum" || !def.options || def.options.some((o) => o.value === String(old));
    };
    const params = Object.fromEntries(Object.entries(defaults).map(([k, v]) => [k, keep(k, v) ? d.params[k] : v]));
    update({ codec, params });
  };
  const visible = schema.params.filter((p) => isParamVisible(p, withDefaults(schema, d.params)));
  const main = visible.filter((p) => p.face);
  const rest = visible.filter((p) => !p.face);
  const changed = (p: EncoderParamDef) => isParamChanged(p, d.params[p.name]);
  const setParam = (name: string, v: string | number | boolean) => update({ params: { ...d.params, [name]: v } });
  const help = (p: EncoderParamDef) => {
    const option = encoderParamDocRef(p);
    return option && <HelpButton label={`Help for ${option}`}>{() => <EncoderOptionHelp codec={d.codec} option={option} />}</HelpButton>;
  };

  return (
    <>
      <p className="muted small">
        {users === 0 ? "Not connected to an encoder yet: wire its output to the top pad of encoders." : `Used by ${users} encoder${users > 1 ? "s" : ""}.`}
      </p>
      <Section title="Codec" changed={main.some(changed)} help={<HelpButton label={`Help for the ${d.codec} encoder`}>{() => <EncoderHelpContent codec={d.codec} />}</HelpButton>}>
        <Field label="Encoder">
          <select value={d.codec} onChange={(e) => setCodec(e.target.value)}>
            {ENCODER_GROUPS.map(({ label, has }) => {
              const group = known.filter((k) => has(k.codec));
              return (
                group.length > 0 && (
                  <optgroup key={label} label={label}>
                    {group.map((k) => (
                      <option key={k.codec} value={k.codec}>
                        {k.label}{caps && available.size && !available.has(k.codec) ? " — not in your ffmpeg" : ""}
                      </option>
                    ))}
                  </optgroup>
                )
              );
            })}
            {images.length > 0 && (
              <optgroup label="Image sequences">
                {images.map((k) => (
                  <option key={k.codec} value={k.codec}>
                    {k.label}{caps && available.size && !available.has(k.codec) ? " — not in your ffmpeg" : ""}
                  </option>
                ))}
              </optgroup>
            )}
            {others.length > 0 && (
              <optgroup label="Other encoders in your ffmpeg (generic options)">
                {others.map((n) => (
                  <option key={n} value={n}>{n}</option>
                ))}
              </optgroup>
            )}
            {!known.some((k) => k.codec === d.codec) && !others.includes(d.codec) && <option value={d.codec}>{d.codec}</option>}
          </select>
        </Field>
        {main.map((p) =>
          p.name === "gpu" && isGpuEncoder(d.codec) ? (
            <EncoderGpuField key={p.name} paramsId={id} value={String(d.params.gpu ?? "")} onChange={(v) => setParam("gpu", v)} help={help(p)} />
          ) : (
            <ParamField key={p.name} def={p} value={d.params[p.name]} onChange={(v) => setParam(p.name, v)} help={help(p)} />
          ),
        )}
      </Section>
      {rest.length > 0 && (
        <Section title="Advanced" collapsed changed={rest.some(changed)}>
          {rest.map((p) => (
            <ParamField key={p.name} def={p} value={d.params[p.name]} onChange={(v) => setParam(p.name, v)} help={help(p)} />
          ))}
        </Section>
      )}
      <Section title="Extra options" collapsed changed={d.extra.length > 0}>
        <p className="muted small">Emitted as <code>-key:{d.media[0]}:N value</code> with this stream's specifier.</p>
        <KVTable rows={d.extra} onChange={(extra) => update({ extra })} keyPlaceholder="g" valuePlaceholder="250" />
      </Section>
    </>
  );
}

// ---------------------------------------------------------------- muxer

const DISPOSITIONS = [
  { value: "", label: "(leave as is)" },
  { value: "default", label: "default" },
  { value: "forced", label: "forced" },
  { value: "default+forced", label: "default + forced" },
  { value: "0", label: "none (clear)" },
];

const fileName = (p: string) => p.split(/[\\/]/).pop() ?? p;

/** Automatic name settings per Output, so switching to manual and back keeps them. */
const lastAutoName = new Map<string, AutoName>();

function MuxerInspector({ id, d }: { id: string; d: MuxerNodeData }) {
  const update = useUpdate<MuxerNodeData>(id);
  const caps = useGraph((s) => s.caps);
  const nodes = useGraph((s) => s.nodes);
  const edges = useGraph((s) => s.edges);
  const self = nodes.find((n) => n.id === id) as GNode<MuxerNodeData> | undefined;
  const path = self ? outputPath({ nodes: nodes as GNode[], edges }, { ...self, data: d }) : d.path;
  const fmt = resolveFormat({ format: d.format, path });
  const dateSource = self ? dateSourcePath({ nodes: nodes as GNode[], edges }, { ...self, data: d }) : undefined;
  const auto = d.autoName;
  if (auto) lastAutoName.set(id, auto);
  const setAuto = (patch: Partial<AutoName>) => auto && update({ autoName: { ...auto, ...patch } });
  const formats = [...new Set([...COMMON_FORMATS, ...(caps?.muxers.map((m) => m.name) ?? [])])];

  const connected = d.slots.filter((s) => edges.some((e) => e.target === id && e.targetHandle === s.id));
  const describe = (slot: MuxSlot): { media?: Media; what: string } => {
    const e = edges.find((x) => x.target === id && x.targetHandle === slot.id)!;
    const via = slotSource({ nodes: nodes as GNode[], edges }, e);
    const src = via.node;
    const pad = findPad(src as GNode | undefined, via.edge.sourceHandle, "source");
    const media = pad?.type.media === "any" ? undefined : pad?.type.media;
    const what = src?.data.kind === "encoder" ? `encode ${resolveEncoder({ nodes: nodes as GNode[], edges }, src as GNode<EncoderNodeData>).codec}` : src?.data.kind === "input" ? `copy ${pad?.label ?? ""}` : "?";
    return { media, what: via.hdr10plus ? `${what} + HDR10+` : what };
  };
  const setSlot = (slotId: string, patch: Partial<MuxSlot>) => update({ slots: d.slots.map((s) => (s.id === slotId ? { ...s, ...patch } : s)) });
  const move = (slotId: string, dir: -1 | 1) => {
    const order = connected.map((s) => s.id);
    const i = order.indexOf(slotId);
    const j = i + dir;
    if (j < 0 || j >= order.length) return;
    [order[i], order[j]] = [order[j], order[i]];
    const spare = d.slots.filter((s) => !order.includes(s.id));
    update({ slots: [...order.map((sid) => d.slots.find((s) => s.id === sid)!), ...spare] });
  };

  return (
    <>
      <Field label="Enabled" hint="Off: left out of the command, with the nodes that only feed it">
        <Toggle checked={!d.disabled} onChange={(on) => update({ disabled: !on })} label="Render this Output" />
      </Field>
      <Section title="File">
        <Field label="Automatic name" hint="Folder, prefix, Input name, suffix and extension">
          <Toggle
            checked={!!auto}
            // turning it off keeps the automatic path as a starting point when there is no manual one
            onChange={(on) => update(on ? { autoName: lastAutoName.get(id) ?? { ...DEFAULT_AUTO_NAME } } : { autoName: undefined, path: d.path.trim() ? d.path : path })}
            label="Name the file after the Input"
          />
        </Field>
        {auto ? (
          <>
            <Field label="Folder">
              <CommitText value={auto.dir} onCommit={(dir) => setAuto({ dir })} placeholder="same as the Input" />
            </Field>
            <div className="row">
              <button
                onClick={async () => {
                  const dir = await pickFolder(auto.dir);
                  if (dir) setAuto({ dir });
                }}
              >
                Browse…
              </button>
              <button disabled={!auto.dir} onClick={() => setAuto({ dir: "" })}>Same as Input</button>
            </div>
            <Field label="Prefix">
              <CommitText value={auto.prefix} onCommit={(prefix) => setAuto({ prefix })} />
            </Field>
            <Field label="Suffix">
              <CommitText value={auto.suffix} onCommit={(suffix) => setAuto({ suffix })} />
            </Field>
            <Field label="Extension">
              <select value={auto.ext} onChange={(e) => setAuto({ ext: e.target.value })}>
                <option value="">auto (mkv with video, else the Input's)</option>
                {Object.keys(EXT_FORMAT).map((x) => (
                  <option key={x} value={x}>.{x}</option>
                ))}
              </select>
            </Field>
            <p className={path ? "auto-path" : "muted"}>{path || "Wire a stream from an Input to name the file."}</p>
          </>
        ) : (
          <>
            <Field label="Path">
              <CommitText value={d.path} onCommit={(path) => update({ path })} placeholder="/path/to/output.mp4 or frames_%05d.png" />
            </Field>
            <div className="row">
              <button
                onClick={async () => {
                  const p = await pickSaveFile(d.path || "output.mp4", OUTPUT_FILTERS);
                  // a picked image file becomes a numbered sequence unless one still is wanted
                  if (p) update({ path: resolveFormat({ format: d.format, path: p }) === "image2" && !d.singleImage ? toFramePattern(p) : p });
                }}
              >
                Browse…
              </button>
            </div>
          </>
        )}
        <Field label="Overwrite" hint="Replace the file when it exists. Off: a run asks first, a batch skips the file" changed={d.overwrite === false}>
          <input type="checkbox" checked={d.overwrite !== false} onChange={(e) => update({ overwrite: e.target.checked })} />
        </Field>
        <Field
          label="Write to temporary file first"
          changed={d.partFile === false}
          hint={
            writesPartFile({ ...d, partFile: true, path }, fmt)
              ? "Write <name>.part.<ext>, renamed when the job succeeds. Stopped: it is kept. Failed: it is deleted"
              : path.trim()
                ? "Not for image sequences, several files, pipes or URLs"
                : "The Output has no file name yet"
          }
        >
          <input type="checkbox" checked={d.partFile !== false} disabled={!writesPartFile({ ...d, partFile: true, path }, fmt)} onChange={(e) => update({ partFile: e.target.checked })} />
        </Field>
        <Field label="Keep file date of source file" changed={!!d.keepDates} hint={dateSource ? `Modified and created date of ${fileName(dateSource)}` : "No source file"}>
          <input type="checkbox" checked={!!d.keepDates} disabled={!dateSource && !d.keepDates} onChange={(e) => update({ keepDates: e.target.checked })} />
        </Field>
        <hr className="section-divider" />
        <Field label="Container" hint={d.format === "auto" ? `auto → ${fmt ?? "unknown extension"}` : undefined}>
          <select value={d.format} onChange={(e) => update({ format: e.target.value })}>
            <option value="auto">auto (from extension)</option>
            {formats.map((f) => (
              <option key={f} value={f}>{f}</option>
            ))}
          </select>
        </Field>
        {isMp4Family(fmt) && (
          <Field label="Fast start" hint="-movflags +faststart: index at the front for web streaming">
            <input type="checkbox" checked={d.faststart} onChange={(e) => update({ faststart: e.target.checked })} />
          </Field>
        )}
        {fmt === "image2" && (
          <>
            <Field label="Single image" hint="Write one still (the first frame) instead of a numbered sequence">
              <input type="checkbox" checked={!!d.singleImage} onChange={(e) => update({ singleImage: e.target.checked })} />
            </Field>
            {!d.singleImage && (
              <Field label="First frame number" hint="-start_number: number of the first file">
                <CommitText value={d.startNumber ?? ""} onCommit={(v) => update({ startNumber: v })} placeholder="1" />
              </Field>
            )}
          </>
        )}
        <Field label="End with shortest stream" hint="-shortest: stop when the first stream ends, e.g. a looped image with audio">
          <input type="checkbox" checked={!!d.shortest} onChange={(e) => update({ shortest: e.target.checked })} />
        </Field>
      </Section>
      <Section title={`Streams (${connected.length})`}>
        {connected.length === 0 && <p className="muted">Connect packets from encoders or inputs to the Output node.</p>}
        {connected.map((slot, i) => {
          const { media, what } = describe(slot);
          return (
            <div key={slot.id} className={`slot media-border-${media ?? "any"}`}>
              <div className="slot-head">
                <b>#{i}</b> <MediaBadge media={media} /> <span className="muted">{what}</span>
                <span className="spacer" />
                <button className="icon" disabled={i === 0} onClick={() => move(slot.id, -1)} title="Move up">↑</button>
                <button className="icon" disabled={i === connected.length - 1} onClick={() => move(slot.id, 1)} title="Move down">↓</button>
              </div>
              <Field label="Language" hint="ISO 639-2, e.g. eng, ger, jpn">
                <input type="text" value={slot.language} onChange={(e) => setSlot(slot.id, { language: e.target.value })} />
              </Field>
              <Field label="Title">
                <input type="text" value={slot.title} onChange={(e) => setSlot(slot.id, { title: e.target.value })} />
              </Field>
              <Field label="Disposition">
                <select value={slot.disposition} onChange={(e) => setSlot(slot.id, { disposition: e.target.value })}>
                  {DISPOSITIONS.map((o) => (
                    <option key={o.value} value={o.value}>{o.label}</option>
                  ))}
                </select>
              </Field>
              <Field label="Codec tag" hint="e.g. hvc1 for H.265 on Apple devices">
                <input type="text" value={slot.tag} onChange={(e) => setSlot(slot.id, { tag: e.target.value })} />
              </Field>
            </div>
          );
        })}
      </Section>
      <Section title="Global metadata" collapsed changed={d.metadata.length > 0}>
        <KVTable rows={d.metadata} onChange={(metadata) => update({ metadata })} keyPlaceholder="title" valuePlaceholder="My movie" />
      </Section>
    </>
  );
}

// ---------------------------------------------------------------- HDR10+

const HDR10PLUS_ANALYSIS: ParamDef[] = [
  { name: "analysisWidth", label: "Analysis width", type: "int", default: 960, min: 64, max: 3840, step: 16, description: "Frames are scaled down to this width. Larger is slower and finds slightly higher peaks." },
  { name: "crop", label: "Black bars", type: "string", default: "auto", placeholder: "auto, none or W:H:X:Y", description: "auto: detect them and leave them out of the measurement. none: measure the whole frame. W:H:X:Y: this area." },
  { name: "cropSamples", label: "Frames for bar detection", type: "int", default: 24, min: 1, max: 100, visibleIf: (v) => v.crop === "auto" },
  { name: "blackLevel", label: "Black level", type: "float", default: 10, min: 0, max: 100, step: 1, description: "10-bit luma above black (64) that still counts as black.", visibleIf: (v) => v.crop === "auto" },
  { name: "perFrame", label: "Per frame", type: "bool", default: false, description: "One set of values per frame instead of one per scene." },
  { name: "sceneThreshold", label: "Scene cut threshold", type: "float", default: 0.04, min: 0, max: 0.5, step: 0.005, description: "Smallest picture change that starts a new scene.", visibleIf: (v) => !v.perFrame },
  { name: "sceneRatio", label: "Scene cut ratio", type: "float", default: 3, min: 1, max: 10, step: 0.5, description: "A cut must also be this many times the recent average change.", visibleIf: (v) => !v.perFrame },
  { name: "minSceneLen", label: "Shortest scene (frames)", type: "int", default: 8, min: 1, max: 240, visibleIf: (v) => !v.perFrame },
  {
    name: "percentiles",
    label: "Percentiles",
    type: "enum",
    default: "hdr10plus",
    options: [
      { value: "hdr10plus", label: "HDR10+ convention" },
      { value: "plain", label: "plain percentiles" },
    ],
    description: "HDR10+ convention: slot 5 holds the 99.99 % peak, slot 10 the share of pixels up to 100 nits, slot 99 the 99.98 % value.",
  },
  { name: "saveJson", label: "Keep the JSON", type: "bool", default: false, description: "Save the measured metadata next to the output (<name>.hdr10plus.json)." },
];

function Hdr10PlusInspector({ id, d }: { id: string; d: Hdr10PlusNodeData }) {
  const update = useUpdate<Hdr10PlusNodeData>(id);
  const values = d as unknown as ParamValues;
  return (
    <>
      <p className="muted small">Adds HDR10+ dynamic metadata to an HEVC or AV1 stream. The job measures the frames on the frames pad, encodes, then writes the metadata into every frame of the output. Audio, subtitles and timestamps are kept.</p>
      <Field label="Metadata" hint="Measure the video, or use an HDR10+ JSON file (hdr10plus_tool, DaVinci Resolve).">
        <select value={d.source} onChange={(e) => update({ source: e.target.value as Hdr10PlusNodeData["source"] })}>
          <option value="analyse">Measure the frames</option>
          <option value="json">From a JSON file</option>
        </select>
      </Field>
      {d.source === "json" ? (
        <ParamField
          def={{ name: "jsonPath", label: "JSON file", type: "file", default: "", placeholder: "/path/to/hdr10plus.json", fileFilters: [{ name: "HDR10+ JSON", extensions: ["json"] }] }}
          value={d.jsonPath}
          onChange={(v) => update({ jsonPath: String(v) })}
        />
      ) : (
        <Section title="Analysis" changed={HDR10PLUS_ANALYSIS.some((p) => isParamVisible(p, values) && isParamChanged(p, values[p.name]))}>
          {HDR10PLUS_ANALYSIS.filter((p) => isParamVisible(p, values)).map((p) => (
            <ParamField key={p.name} def={p} value={values[p.name]} onChange={(v) => update({ [p.name]: v } as Partial<Hdr10PlusNodeData>)} />
          ))}
        </Section>
      )}
    </>
  );
}

// ---------------------------------------------------------------- stream selector

function SelectorInspector({ id, d }: { id: string; d: SelectorNodeData }) {
  const update = useUpdate<SelectorNodeData>(id);
  const nodes = useGraph((s) => s.nodes);
  const edges = useGraph((s) => s.edges);
  const g = { nodes: nodes as GNode[], edges };
  const pick = selectorPick(g, id);
  const ranked = pick.input?.data.probe ? rankStreams(d, pick.input.data.probe.streams) : [];
  const take = d.take ?? "one";
  const many = take !== "one";
  const triOptions = (what: string) => (
    <>
      <option value="any">Any</option>
      <option value="skip">Skip {what}</option>
      <option value="only">Only {what}</option>
    </>
  );
  return (
    <>
      <p className="muted small">
        {take === "one" ? `Picks one ${d.media} stream` : `Picks ${take === "language" ? `the best ${d.media} stream per language` : `every matching ${d.media} stream`}`} of the Input by these rules, so the graph keeps working with another file. Wire the Input's <b>streams</b> pad into it.
      </p>
      <Field label="Languages" hint="Language codes in order of preference, e.g. eng, ger. Empty: any language.">
        <CommitText value={d.languages} placeholder="any" onCommit={(languages) => update({ languages })} />
      </Field>
      {d.media === "audio" && (
        <>
          <Field label="Min. channels" hint="Skip streams with fewer channels (6 = 5.1). 0: any.">
            <input type="number" min={0} max={16} value={d.minChannels} onChange={(e) => update({ minChannels: Math.max(0, Math.round(Number(e.target.value) || 0)) })} />
          </Field>
          <Field label="Prefer" hint="Most channels, or the layout you encode to: exact matches first, then streams with more channels (downmixed), then fewer.">
            <select value={d.targetChannels} onChange={(e) => update({ targetChannels: Number(e.target.value) })}>
              <option value={0}>Most channels</option>
              {[...new Set([2, 6, 8, d.targetChannels].filter((n) => n > 0))].sort((a, b) => a - b).map((n) => (
                <option key={n} value={n}>{channelsName(n)}</option>
              ))}
            </select>
          </Field>
        </>
      )}
      {d.media === "subtitle" && (
        <>
          <Field label="Forced" hint="Forced subtitles only show foreign-language parts.">
            <select value={d.forced} onChange={(e) => update({ forced: e.target.value as SelectorNodeData["forced"] })}>{triOptions("forced")}</select>
          </Field>
          <Field label="SDH" hint="Subtitles for the deaf and hard of hearing.">
            <select value={d.hearingImpaired} onChange={(e) => update({ hearingImpaired: e.target.value as SelectorNodeData["hearingImpaired"] })}>{triOptions("SDH")}</select>
          </Field>
        </>
      )}
      {d.media !== "video" && (
        <Field label="Skip commentary" hint="Commentary and audio description (by disposition, or 'commentary' in the title).">
          <Toggle checked={d.skipCommentary} onChange={(skipCommentary) => update({ skipCommentary })} label="Skip commentary" />
        </Field>
      )}
      <Field label="Skip titles" hint="Regular expression, case-insensitive. Streams whose title matches are skipped.">
        <CommitText value={d.excludeTitle} placeholder="e.g. director|signs" onCommit={(excludeTitle) => update({ excludeTitle })} />
      </Field>
      <Field label="Take" hint="Several streams: everything this selector feeds is repeated for each one, and the Output gets a slot per stream.">
        <select value={take} onChange={(e) => update({ take: e.target.value as SelectorNodeData["take"] })}>
          <option value="one">One stream</option>
          <option value="language">Best per language</option>
          <option value="all">All matches</option>
        </select>
      </Field>
      {take === "one" ? (
        <Field label="Pick" hint="Best match, or the next ones (to use two streams of the same kind).">
          <select value={d.nth} onChange={(e) => update({ nth: Number(e.target.value) })}>
            {[0, 1, 2, 3].map((n) => (
              <option key={n} value={n}>{n === 0 ? "Best match" : `${n + 1}${n === 1 ? "nd" : n === 2 ? "rd" : "th"} best`}</option>
            ))}
          </select>
        </Field>
      ) : (
        <Field label="Max." hint="At most this many streams. 0: no limit.">
          <input type="number" min={0} max={99} value={d.max ?? 0} onChange={(e) => update({ max: Math.max(0, Math.round(Number(e.target.value) || 0)) })} />
        </Field>
      )}
      <Field label="Required" hint="On: no match is an error. Off: the stream and what only it feeds are left out.">
        <Toggle checked={d.required} onChange={(required) => update({ required })} label="Required" />
      </Field>
      <Section title="Matching streams">
        <p className="muted small">{SELECTOR_RANKING[d.media]}</p>
        {!pick.input ? (
          <p className="muted small">Not connected to an Input.</p>
        ) : !pick.input.data.probe ? (
          <p className="muted small">The Input has no file yet.</p>
        ) : ranked.length === 0 ? (
          <p className="muted small">No stream matches.</p>
        ) : (
          <ol className="selector-matches">
            {ranked.map((s) => (
              <li key={s.index} className={pick.picks.includes(s) ? "picked" : ""}>
                {many && pick.picks.includes(s) ? <b className="pick-no">{pick.picks.indexOf(s) + 1}</b> : null}
                {describePick(s)}
                {s.tags?.title ? <span className="muted"> · {s.tags.title}</span> : null}
              </li>
            ))}
          </ol>
        )}
      </Section>
    </>
  );
}

const SELECTOR_RANKING: Record<SelectorNodeData["media"], string> = {
  video: "Best first: language order, then resolution, bitrate, default flag. Cover images are skipped.",
  audio: "Best first: language order, then channels (most, or the preferred layout), codec (lossless > DTS > E-AC-3 > AC-3 > others), bitrate, default flag.",
  subtitle: "Best first: language order, then default flag, text before image subtitles.",
};

// ---------------------------------------------------------------- preview

function PreviewInspector({ id, d }: { id: string; d: PreviewNodeData }) {
  const update = useUpdate<PreviewNodeData>(id);
  const img = usePreviews((s) => s.byId[id]);
  const busy = img?.status === "rendering";
  return (
    <>
      <p className="muted small">Shows one frame of the video at the wire it is connected to. It is not part of the command.</p>
      <Field label="Time" hint="Added to each Input's start (-ss). Filters that shift time (trim, setpts) are not taken into account. Empty: the first frame." help={previewTimeHelp}>
        <PreviewTimeInput id={id} time={d.time} />
      </Field>
      <Field label="Render automatically" hint="Renders again shortly after the graph changes">
        <Toggle checked={d.auto} onChange={(auto) => update({ auto })} label="Render automatically" />
      </Field>
      <div className="row">
        <button onClick={() => void renderPreview(id, true)} disabled={busy}>{busy ? "Rendering…" : "Render"}</button>
        <button onClick={() => openPreview(id)} disabled={!img?.url}>Open viewer</button>
      </div>
      {img?.status === "error" && <p className="error-text small">{img.error}</p>}
      {img?.width ? <p className="muted small">{img.width}×{img.height}{img.time ? ` · at ${img.time}` : ""}</p> : null}
      {img?.args && (
        <Section title="Preview command" collapsed>
          <div className="preview-command-box">
            <pre className="preview-command">{formatCommand("ffmpeg", img.args, defaultFlavor())}</pre>
            <CopyButton text={formatCommand("ffmpeg", img.args, defaultFlavor())} title="Copy command" />
          </div>
        </Section>
      )}
    </>
  );
}
