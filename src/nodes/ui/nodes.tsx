import { useConnection, type NodeProps } from "@xyflow/react";
import { useEffect, type ReactNode } from "react";
import { PARAMS_PAD, resolveEncoder } from "../../model/encoders";
import type { EncoderNodeData, EncoderParamsNodeData, EncoderSettings, FilterNodeData, Hdr10PlusNodeData, InputNodeData, Media, MuxerNodeData, PadDef, ParamDef, PreviewNodeData, SelectorNodeData } from "../../model/types";
import { channelsName, describePick, selectorPick } from "../../model/selectors";
import { outputPath } from "../../model/outputName";
import { useShallow } from "zustand/react/shallow";
import { useDerived } from "../../ui/derived";
import { thumbSize } from "../../ui/imageView";
import { openPreview, renderPreview, usePreviews } from "../../ui/previews";
import { useGraph, type AppNode } from "../../store/graph";
import { resolveFormat } from "../../validation/compat";
import { findPad, getPads, groupInputPads, HDR10PLUS_FRAMES, hdr10plusCopySource, nodeMedia, nodeTitle, slotSource, type InputPadGroupId } from "../defs";
import { changedEncoderParams, getEncoderSchema, isParamChanged, withDefaults } from "../defs/encoders";
import { defaultParams } from "../defs/filters";
import { filterDefOf } from "../defs/generic";
import { letterboxAutoDetectPath, LETTERBOX_ID } from "../../model/letterbox";
import { Toggle } from "../../inspector/widgets";
import type { GEdge, GNode } from "../../model/types";
import { NodeShell, PadGroup, PadRow } from "./NodeShell";
import { ApiBadge, withoutApiSuffix } from "./ApiBadge";

const basename = (p: string) => p.split(/[\\/]/).pop() ?? p;

/** A param value as the node face shows it: file names, on/off, option labels. */
function faceValue(p: ParamDef, value: unknown): string {
  const v = String(value ?? p.default);
  if (p.type === "file") return v ? basename(v) : "—";
  if (p.type === "bool") return v === "true" ? "on" : "off";
  // an empty value shows the placeholder (what ffmpeg does without it: "60", "to end")
  return p.options?.find((o) => o.value === v)?.label ?? (v === "" ? (p.placeholder ?? "—") : v);
}

/** One label/value row; long values are cut off, with the whole value in the tooltip. */
function FaceRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="face-row">
      <span>{label}</span>
      <b className="face-value" title={value}>
        {value}
      </b>
    </div>
  );
}

function InputNode({ id, data, selected }: NodeProps<AppNode>) {
  const d = data as InputNodeData;
  const pads = getPads({ id, position: { x: 0, y: 0 }, data: d });
  const dur = Number(d.probe?.format.duration);
  // narrow selectors: re-render only when this node's connections or a reverse drag change
  const connectedKey = useGraph((s) =>
    s.edges
      .filter((e) => e.source === id)
      .map((e) => e.sourceHandle ?? "")
      .join(","),
  );
  const reverseDrag = useConnection((c) => c.inProgress && c.fromHandle?.type === "target");
  const updateData = useGraph((s) => s.updateData);
  const { main, groups } = groupInputPads(pads.outputs, new Set(connectedKey.split(",")));
  const isOpen = (g: InputPadGroupId) => !!d.ui?.[g] || reverseDrag;
  const rendered = [...main, ...groups.flatMap((g) => (isOpen(g.id) ? g.pads : []))];
  const toggle = (g: InputPadGroupId) =>
    // folding pad groups is a view change, not an undo step
    updateData(id, (nd) => (nd.kind === "input" ? { ...nd, ui: { ...nd.ui, [g]: !nd.ui?.[g] } } : nd), { history: false });
  const outputContent = (
    <>
      {main.map((p) => (
        <PadRow key={p.id} pad={p} side="out" />
      ))}
      {groups.map((g) => (
        <PadGroup key={g.id} title={g.title} pads={g.pads} open={isOpen(g.id)} onToggle={() => toggle(g.id)} />
      ))}
    </>
  );
  return (
    <NodeShell
      id={id}
      title="Input"
      subtitle={d.path ? basename(d.path) : undefined}
      selected={selected}
      inputs={[]}
      outputs={rendered}
      outputContent={outputContent}
      layoutKey={groups.map((g) => `${g.id}:${isOpen(g.id)}`).join(",")}
    >
      {!d.path && <div className="muted">Pick a file in the inspector →</div>}
      {d.probing && <div className="muted">Probing…</div>}
      {!!d.batch?.items.length && <div className="muted small" title={d.batch.items.join("\n")}>Batch: {d.batch.items.length} item{d.batch.items.length === 1 ? "" : "s"}</div>}
      {d.probeError && <div className="error-text">{d.probeError}</div>}
      {d.probe && (
        <div className="muted small">
          {d.probe.format.format_name}
          {Number.isFinite(dur) ? ` · ${dur.toFixed(1)} s` : ""}
          {d.options.ss || d.options.t ? ` · trim ${d.options.ss || "0"}+${d.options.t || "∞"}` : ""}
        </div>
      )}
    </NodeShell>
  );
}

function FilterNode({ id, data, selected }: NodeProps<AppNode>) {
  const d = data as FilterNodeData;
  const def = filterDefOf(d);
  const pads = getPads({ id, position: { x: 0, y: 0 }, data: d });
  const loadFilterHelp = useGraph((s) => s.loadFilterHelp);
  const needsHelp = !!d.generic && !d.generic.help && !d.generic.error;
  useEffect(() => {
    if (needsHelp) void loadFilterHelp(id);
  }, [needsHelp, id, loadFilterHelp]);
  // Remove letterbox: detect by itself when first connected and when the Input's file changes
  const isLb = d.defId === LETTERBOX_ID;
  const lbPath = useGraph((s) => (isLb ? letterboxAutoDetectPath({ nodes: s.nodes as GNode[], edges: s.edges }, { id, position: { x: 0, y: 0 }, data: d }) : ""));
  const detectLetterbox = useGraph((s) => s.detectLetterbox);
  useEffect(() => {
    if (lbPath) void detectLetterbox(id);
  }, [lbPath, id, detectLetterbox]);
  const visible = (p: NonNullable<typeof def>["params"][number]) => !p.visibleIf || p.visibleIf({ ...defaultParams(def!.params), ...d.params });
  // generic nodes show every option that differs from ffmpeg's defaults (all of them, so screenshots show the whole setup)
  const face = d.generic
    ? (def?.params.filter((p) => !p.ui && isParamChanged(p, d.params[p.name])) ?? [])
    : (def?.params.filter((p) => p.face && visible(p)) ?? []);
  return (
    <NodeShell id={id} title={def?.gpu ? withoutApiSuffix(nodeTitle(d)) : nodeTitle(d)} badge={def?.gpu && <ApiBadge api={def.gpu} />} subtitle={isLb ? (d.letterbox?.running ? "detecting…" : "crop") : d.generic ? (d.generic.help ? "ffmpeg filter" : d.generic.error ? "options unavailable" : "reading options…") : def?.ffName} media={nodeMedia(d)} selected={selected} inputs={pads.inputs} outputs={pads.outputs}>
      {face.length > 0 && (
        <div className="face">
          {face.map((p) => (
            <FaceRow key={p.name} label={p.label ?? p.name} value={faceValue(p, d.params[p.name])} />
          ))}
        </div>
      )}
    </NodeShell>
  );
}

/** codec + quality/bitrate rows shared by encoder and parameters nodes. */
function SettingsFace({ s, extra }: { s: EncoderSettings & { media: EncoderNodeData["media"] }; extra?: ReactNode }) {
  const schema = getEncoderSchema(s.codec, s.media);
  const summary = schema.summary?.(withDefaults(schema, s.params));
  return (
    <div className="face">
      <div className="face-row">
        <span>codec</span>
        <b>{s.codec}</b>
      </div>
      {summary && (
        <div className="face-row">
          <span>{s.media === "video" ? "quality" : "bitrate"}</span>
          <b>{summary}</b>
        </div>
      )}
      {extra}
    </div>
  );
}

function EncoderParamsNode({ id, data, selected }: NodeProps<AppNode>) {
  const d = data as EncoderParamsNodeData;
  const pads = getPads({ id, position: { x: 0, y: 0 }, data: d });
  const users = useGraph((s) => s.edges.filter((e) => e.source === id && e.sourceHandle === PARAMS_PAD).length);
  // every setting that isn't the default, so a screenshot shows the whole encode
  const changed = changedEncoderParams(getEncoderSchema(d.codec, d.media), d.params);
  const extra = (d.extra ?? []).filter((x) => x.key.trim());
  return (
    <NodeShell id={id} title={nodeTitle(d)} media={d.media} selected={selected} inputs={pads.inputs} outputs={pads.outputs}>
      <SettingsFace
        s={d}
        extra={
          <>
            {changed.map((p) => (
              <FaceRow key={p.name} label={p.label ?? p.name} value={faceValue(p, d.params[p.name])} />
            ))}
            {extra.map((x, i) => (
              <FaceRow key={`extra-${i}`} label={`-${x.key.trim().replace(/^-+/, "")}`} value={x.value === "" ? "—" : x.value} />
            ))}
            <div className="face-row">
              <span>used by</span>
              <b>{users ? `${users} encoder${users > 1 ? "s" : ""}` : "—"}</b>
            </div>
          </>
        }
      />
    </NodeShell>
  );
}

function EncoderNode({ id, data, selected }: NodeProps<AppNode>) {
  const d = data as EncoderNodeData;
  const pads = getPads({ id, position: { x: 0, y: 0 }, data: d });
  // the settings live on the parameters node wired to the top pad
  const params = useGraph((s) => {
    const e = s.edges.find((x) => x.target === id && x.targetHandle === PARAMS_PAD);
    const n = e && s.nodes.find((x) => x.id === e.source);
    return n?.data.kind === "encparams" ? (n.data as EncoderParamsNodeData) : undefined;
  });
  return (
    <NodeShell id={id} title={nodeTitle(d)} media={d.media} selected={selected} inputs={pads.inputs} outputs={pads.outputs}>
      {params && params.media === d.media ? (
        <SettingsFace s={params} />
      ) : (
        <div className="face">
          <div className="face-row error-text">no parameters connected</div>
        </div>
      )}
    </NodeShell>
  );
}

function MuxerNode({ id, data, selected }: NodeProps<AppNode>) {
  const d = data as MuxerNodeData;
  const updateData = useGraph((s) => s.updateData);
  const nodes = useGraph((s) => s.nodes);
  const edges = useGraph((s) => s.edges);
  const copiesOf = useDerived().copies;
  const counters: Partial<Record<Media, number>> = {};
  const labels = new Map<string, { label: string; media?: Media }>();
  for (const slot of d.slots) {
    const e = edges.find((x) => x.target === id && x.targetHandle === slot.id);
    if (!e) {
      labels.set(slot.id, { label: "+ connect stream" });
      continue;
    }
    const via = slotSource({ nodes: nodes as GNode[], edges }, e);
    const src = via.node;
    const sel = via.selector ? nodes.find((n) => n.id === via.selector)?.data : undefined;
    const pad = findPad(src, via.edge.sourceHandle, "source");
    const media = pad?.type.media === "any" ? undefined : (pad?.type.media ?? (sel?.kind === "selector" ? sel.media : undefined));
    // a wire repeated per stream fills that many output streams
    const copies = copiesOf.get(e.id) ?? 1;
    const k = media ? (counters[media] = (counters[media] ?? -1) + 1) : 0;
    if (media) counters[media]! += copies - 1;
    const what =
      src?.data.kind === "encoder"
        ? resolveEncoder({ nodes: nodes as GNode[], edges }, src as GNode<EncoderNodeData>).codec
        : src?.data.kind === "input"
          ? "copy"
          : via.selector
            ? "no stream"
            : "?";
    labels.set(slot.id, { label: `${media ?? "?"} ${k}${copies > 1 ? `–${k + copies - 1}` : ""} · ${what}${copies > 1 ? ` ×${copies}` : ""}${via.hdr10plus ? " · HDR10+" : ""}${slot.language ? ` [${slot.language}]` : ""}`, media });
  }
  const inputs: PadDef[] = getPads({ id, position: { x: 0, y: 0 }, data: d }).inputs.map((p) => ({ ...p, label: labels.get(p.id)?.label ?? p.label }));
  const path = outputPath({ nodes: nodes as GNode[], edges }, { id, position: { x: 0, y: 0 }, data: d });
  const fmt = resolveFormat({ format: d.format, path });
  const missing = d.autoName ? "Wire a stream from an Input to name the file" : "Set a file name in the inspector →";
  return (
    <NodeShell
      id={id}
      title="Output"
      headerExtra={<Toggle small checked={!d.disabled} onChange={(on) => updateData(id, { disabled: !on })} label={d.disabled ? "Disabled: click to render this Output" : "Enabled: click to leave this Output out"} />}
      subtitle={path ? basename(path) : undefined}
      selected={selected}
      inputs={inputs}
      outputs={[]}
      inputMedia={(p) => labels.get(p.id)?.media}
    >
      <div className="muted small">{d.disabled ? "disabled: not rendered" : fmt === "image2" ? (d.singleImage ? "single image" : "image sequence") : fmt ? `container: ${fmt}` : path ? "unknown container" : missing}</div>
    </NodeShell>
  );
}

function SelectorNode({ id, data, selected }: NodeProps<AppNode>) {
  const d = data as SelectorNodeData;
  const pads = getPads({ id, position: { x: 0, y: 0 }, data: d });
  const pick = useGraph(useShallow((s) => {
    const p = selectorPick(s as { nodes: GNode[]; edges: GEdge[] }, id);
    return { stream: p.stream ? describePick(p.stream) : "", picks: p.picks.map(describePick).join("|"), count: p.picks.length, problem: p.problem ?? "", matches: p.matches };
  }));
  const take = d.take ?? "one";
  const rules = [
    d.languages.trim() ? d.languages.trim() : "any language",
    d.media === "audio" && d.minChannels > 0 ? `≥ ${d.minChannels} ch` : "",
    d.media === "audio" && d.targetChannels > 0 ? `prefer ${channelsName(d.targetChannels)}` : "",
    d.media === "subtitle" && d.forced !== "any" ? (d.forced === "only" ? "forced only" : "no forced") : "",
    d.media === "subtitle" && d.hearingImpaired !== "any" ? (d.hearingImpaired === "only" ? "SDH only" : "no SDH") : "",
    take === "one" && d.nth > 0 ? `${ordinal(d.nth + 1)} best` : "",
    take === "language" ? "best per language" : take === "all" ? "all" : "",
    take !== "one" && (d.max ?? 0) > 0 ? `max. ${d.max}` : "",
  ].filter(Boolean);
  const picks = pick.picks ? pick.picks.split("|") : [];
  const result =
    pick.stream ||
    (pick.problem === "unwired" ? "connect an Input" : pick.problem === "noprobe" ? "no file yet" : d.required ? "no match" : "no match: left out");
  return (
    <NodeShell id={id} title={nodeTitle(d)} media={d.media} selected={selected} inputs={pads.inputs} outputs={pads.outputs}>
      <div className="face">
        <div className="face-row muted small">{rules.join(" · ")}</div>
        {picks.length > 1 ? (
          <>
            {picks.slice(0, 3).map((p) => (
              <div key={p} className="face-row">→ <b>{p}</b></div>
            ))}
            {picks.length > 3 && <div className="face-row muted small">+{picks.length - 3} more</div>}
          </>
        ) : (
          <div className={`face-row ${pick.stream ? "" : d.required && pick.problem === "nomatch" ? "error-text" : "muted"}`} title={pick.matches ? `${pick.matches} matching` : undefined}>
            → <b>{result}</b>
          </div>
        )}
      </div>
    </NodeShell>
  );
}

const ordinal = (n: number) => `${n}${n === 2 ? "nd" : n === 3 ? "rd" : "th"}`;

const THUMB_MAX = { width: 176, height: 176 };
const THUMB_EMPTY = { width: 176, height: 99 };

function PreviewNode({ id, data, selected }: NodeProps<AppNode>) {
  const d = data as PreviewNodeData;
  const img = usePreviews((s) => s.byId[id]);
  const pads = getPads({ id, position: { x: 0, y: 0 }, data: d });
  const busy = img?.status === "rendering";
  const caption = img?.width ? `${img.width}×${img.height}${img.time ? ` · at ${img.time}` : ""}` : "";
  return (
    <NodeShell
      id={id}
      title="Preview"
      media="video"
      selected={selected}
      inputs={pads.inputs}
      outputs={[]}
      headerExtra={
        <button className="icon small nodrag" title="Render again" aria-label="Render again" disabled={busy} onClick={(e) => (e.stopPropagation(), void renderPreview(id, true))}>
          ↻
        </button>
      }
    >
      <button
        type="button"
        className={`preview-thumb nodrag ${busy ? "busy" : ""} ${img?.url ? "" : "empty"}`}
        title={img?.url ? "Open the viewer" : undefined}
        onClick={() => img?.url && openPreview(id)}
      >
        {img?.url ? (
          // the frame's own aspect ratio; the checkerboard shows only through transparent pixels
          <img className="checker" src={img.url} alt="Preview frame" draggable={false} style={img.width && img.height ? thumbSize({ width: img.width, height: img.height }, THUMB_MAX) : THUMB_EMPTY} />
        ) : (
          <span className="muted small">{busy ? "" : d.auto ? "No frame yet" : "Click ↻ to render"}</span>
        )}
        {busy && <span className="preview-spinner" aria-label="Rendering" />}
      </button>
      {img?.status === "error" ? (
        <div className="small error-text preview-msg" title={img.error}>{img.error}</div>
      ) : (
        <div className="muted small preview-msg">{busy ? "rendering…" : caption || (d.time ? `at ${d.time}` : "first frame")}</div>
      )}
    </NodeShell>
  );
}

function Hdr10PlusNode({ id, data, selected }: NodeProps<AppNode>) {
  const d = data as Hdr10PlusNodeData;
  // a stream copy is measured from the copy itself
  const copied = useGraph((s) => !!hdr10plusCopySource(s as { nodes: GNode[]; edges: GEdge[] }, id));
  const pads = getPads({ id, position: { x: 0, y: 0 }, data: d });
  const inputs = copied ? pads.inputs.map((p) => (p.id === HDR10PLUS_FRAMES ? { ...p, label: "frames (unused)" } : p)) : pads.inputs;
  const crop = d.crop === "auto" ? "auto crop" : d.crop === "none" ? "no crop" : `crop ${d.crop}`;
  return (
    <NodeShell id={id} title="HDR10+" media="video" selected={selected} inputs={inputs} outputs={pads.outputs}>
      <div className="face">
        {d.source === "json" ? (
          <div className="face-row" title={d.jsonPath}>
            JSON: <b>{d.jsonPath ? basename(d.jsonPath) : "—"}</b>
          </div>
        ) : (
          <div className="face-row">
            analyse · {d.perFrame ? "per frame" : "per scene"} · {crop}
          </div>
        )}
      </div>
    </NodeShell>
  );
}

export const nodeTypes = {
  "ff-input": InputNode,
  "ff-filter": FilterNode,
  "ff-encparams": EncoderParamsNode,
  "ff-encoder": EncoderNode,
  "ff-muxer": MuxerNode,
  "ff-preview": PreviewNode,
  "ff-hdr10plus": Hdr10PlusNode,
  "ff-selector": SelectorNode,
};
