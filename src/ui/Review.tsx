// What a command would do to the graph, shown before it is applied (Paste command, Ask AI).
import type { MergeChange } from "../import/merge";
import type { Review } from "../import/importCommand";
import type { ImportNote } from "../import/parseArgs";
import { useGraph } from "../store/graph";

const KINDS: Record<MergeChange["kind"], string> = { changed: "changed", added: "new", removed: "removed" };

export const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
const rank = (l: string) => (l === "error" ? 0 : l === "warning" ? 1 : 2);

/** Changed nodes, or nodes to add; 0 = nothing to apply. */
export const reviewSize = (r: Review | undefined) => (!r ? 0 : r.mode === "merge" ? r.changes.length : r.graph.nodes.length);
export const applyLabel = (mode: Review["mode"], size: number) => (mode === "merge" ? "Apply changes" : size ? `Add ${count(size, "node")}` : "Add to graph");

/** Puts the reviewed change into the graph as one undo step. */
export function applyReview(r: Review) {
  const st = useGraph.getState();
  const warnings = r.notes.filter((x) => x.level !== "info").length;
  const more = warnings ? `, ${count(warnings, "warning")}` : "";
  if (r.mode === "merge") {
    st.replaceGraph(r.graph);
    st.showToast(`${count(r.changes.length, "node")} changed, added or removed${more}. Undo brings the old graph back.`);
  } else {
    st.insertGraph(r.graph);
    st.showToast(`Added ${count(r.graph.nodes.length, "node")}${more}.`);
  }
}

export function ChangeList({ list }: { list: MergeChange[] }) {
  return (
    <ul className="change-list merge">
      {list.map((c) => (
        <li key={c.nodeId}>
          <span className={`level ${c.kind}`}>{KINDS[c.kind]}</span>
          <span>
            <b>{c.title}</b>
            {c.detail && <span className="detail"> {c.detail}</span>}
          </span>
          {c.lines.map((l, i) => (
            <span key={i} className="note small">{l}</span>
          ))}
          {c.warning && <span className="note small warn">{c.warning}</span>}
        </li>
      ))}
    </ul>
  );
}

/** Problems first. */
export function Notes({ notes }: { notes: ImportNote[] }) {
  if (!notes.length) return null;
  return (
    <ul className="import-notes small">
      {[...notes].sort((a, b) => rank(a.level) - rank(b.level)).map((n, i) => (
        <li key={i} className={n.level}>{n.text}</li>
      ))}
    </ul>
  );
}
