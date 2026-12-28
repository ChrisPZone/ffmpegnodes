import { useEffect, useMemo, useRef, useState } from "react";
import * as ipc from "../ipc/ffmpeg";
import { askAi, type Answer } from "../ai/ask";
import { canMerge, checkAnswer } from "../ai/check";
import { aiPrompt } from "../ai/prompt";
import { aiProvider, aiReady, chatBody, chatUrl, parseReply, type AiMessage } from "../ai/providers";
import type { Review } from "../import/importCommand";
import { serialize } from "../serializer";
import { defaultFlavor } from "../serializer/shellQuote";
import { filterHelpFor, newId, useGraph } from "../store/graph";
import type { Graph } from "../model/types";
import { AiSetupDialog, messageOf } from "./AiSetupDialog";
import { CopyButton } from "./CopyButton";
import { useDerived } from "./derived";
import { ChangeList, Notes, applyLabel, applyReview, reviewSize } from "./Review";

/** Lines of a failed job's log that go along. */
const LOG_LINES = 40;

const PHASES = { asking: "Waiting for the answer", correcting: "Correcting the command", checking: "Comparing with the graph" };

interface Turn {
  question: string;
  answer: Answer<Review>;
  /** The graph the answer was checked against. */
  graph: Graph;
}

/** Sends the graph's command and a request to the AI service and shows what its answer would change. */
export function AskAiDialog({ onClose }: { onClose: () => void }) {
  const settings = useGraph((s) => s.settings);
  const caps = useGraph((s) => s.caps);
  const gpus = useGraph((s) => s.gpus);
  const jobs = useGraph((s) => s.jobs);
  const { graph, ser, diagnostics } = useDerived();
  const ai = settings.ai;
  const [setup, setSetup] = useState(!aiReady(ai));
  const [text, setText] = useState("");
  const [withLog, setWithLog] = useState(true);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [error, setError] = useState<string>();
  const [phase, setPhase] = useState<keyof typeof PHASES>();
  const [seconds, setSeconds] = useState(0);
  const request = useRef<string>(undefined);
  const last = turns[turns.length - 1];

  const merge = canMerge(graph);
  // the starter graph: every other problem comes from the missing file
  const noFile = !graph.nodes.some((n) => n.data.kind === "input" && n.data.path.trim());
  const problem = ser.diagnostics.find((d) => d.severity === "error")?.message ?? (ser.outputs.length ? undefined : "The graph has no Output with streams yet.");
  const broken = !merge || !problem ? undefined : noFile ? "Choose a file in the Input node first, or start with New graph." : `Fix this first: ${problem}`;
  const lastJob = jobs[jobs.length - 1];
  const failedLog = lastJob?.result === "failed" ? lastJob.log.slice(-LOG_LINES) : undefined;

  // the first message; later ones are only the text
  const prompt = useMemo(() => {
    const tagged = merge ? serialize(graph, { instanceIds: true }) : undefined;
    return aiPrompt({
      args: tagged?.args ?? [],
      inputOrder: tagged?.inputOrder ?? [],
      graph,
      flavor: defaultFlavor(),
      caps,
      gpus,
      problems: merge ? diagnostics.filter((d) => d.severity === "error").map((d) => d.message) : [],
      log: withLog ? failedLog : undefined,
      request: text,
    });
  }, [graph, merge, diagnostics, caps, gpus, withLog, failedLog, text]);

  useEffect(() => {
    if (!phase) return;
    setSeconds(0);
    const t = setInterval(() => setSeconds((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, [phase]);
  const stop = () => {
    if (request.current) void ipc.aiCancel(request.current);
    request.current = undefined;
  };
  useEffect(() => stop, []);
  const stopClicked = () => {
    stop();
    setPhase(undefined);
  };

  const files = { probe: (path: string, args: string[]) => ipc.probeFile(path, settings, args), filterHelp: (name: string) => filterHelpFor(name, settings) };
  const check = (answer: string, g: Graph) => checkAnswer(answer, g, files, { caps, gpus, newId });

  const ask = async () => {
    const question = text.trim();
    if (!question || phase || broken || !aiReady(ai)) return;
    const { protocol } = aiProvider(ai.provider);
    const id = newId("ai");
    request.current = id;
    setPhase("asking");
    setError(undefined);
    const messages: AiMessage[] = [...(last?.answer.messages ?? []), { role: "user", content: last ? question : prompt }];
    try {
      const answer = await askAi<Review>(
        messages,
        async (m) => {
          // stopped while the first answer was checked
          if (request.current !== id) throw new Error("cancelled");
          const r = await ipc.aiRequest(id, chatUrl(protocol, ai.url), protocol, chatBody(protocol, ai.model, m));
          return parseReply(protocol, r.status, r.body);
        },
        (t) => check(t, graph),
        () => request.current === id && setPhase("correcting"),
      );
      if (request.current !== id) return;
      setTurns([...turns, { question, answer, graph }]);
      setText("");
    } catch (e) {
      const m = messageOf(e);
      if (request.current === id && m !== "cancelled") setError(m);
    } finally {
      // after Stop the next question may be running already
      if (request.current === id) {
        request.current = undefined;
        setPhase(undefined);
      }
    }
  };

  // a later answer without a command (an explanation, a question) leaves the proposal in place
  const proposal = last && (last.answer.result || last.answer.problems.length ? last : ([...turns].reverse().find((t) => t.answer.result) ?? last));
  const result = proposal?.answer.result;
  const size = reviewSize(result);

  const apply = async () => {
    if (!result || !proposal || phase) return;
    const st = useGraph.getState();
    if (st.nodes !== proposal.graph.nodes || st.edges !== proposal.graph.edges) {
      // e.g. a file was read meanwhile: compare again instead of putting old nodes back
      const now: Graph = { nodes: st.nodes, edges: st.edges };
      setPhase("checking");
      setError(undefined);
      try {
        const again = await check(proposal.answer.text, now);
        setTurns((all) => all.map((t) => (t === proposal ? { ...t, graph: now, answer: { ...t.answer, result: again.result, problems: again.problems } } : t)));
        st.showToast("The graph changed meanwhile. Check the list again.");
      } catch (e) {
        setError(messageOf(e));
      } finally {
        setPhase(undefined);
      }
      return;
    }
    applyReview(result);
    onClose();
  };

  // keep a question or an answer that is being worked on
  const idle = !phase && !turns.length && !text.trim();

  const talk = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // braces: newer browsers return a promise here, which React would take for a cleanup
    talk.current?.lastElementChild?.scrollIntoView({ block: "nearest" });
  }, [turns.length]);

  const setupClosed = () => {
    const now = useGraph.getState().settings.ai;
    if (!aiReady(now)) return onClose();
    // a conversation belongs to the service and model that had it
    if (now.provider !== ai?.provider || now.url !== ai.url || now.model !== ai.model) setTurns([]);
    setSetup(false);
  };

  if (setup) return <AiSetupDialog onClose={setupClosed} />;
  return (
    <div className="modal-backdrop" onClick={() => idle && onClose()}>
      <div className="modal ask-ai" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Ask AI">
        <div className="row">
          <h3>Ask AI</h3>
          <span className="spacer" />
          <span className="muted small">{ai && `${aiProvider(ai.provider).label} · ${ai.model}`}</span>
          <button className="small" disabled={!!phase} onClick={() => setSetup(true)}>Change…</button>
        </div>
        {last && (
          <div className="ask-ai-talk" ref={talk}>
            {turns.map((t, i) => (
              <div key={i}>
                <p className="question">{t.question}</p>
                <AnswerText text={t.answer.text} />
                {t.answer.corrected && <p className="muted small">The first command had problems and was corrected.</p>}
                {t.answer.unused && (
                  <>
                    <p className="muted small">This command has problems, so the AI was asked to correct it. Its reply is not used:</p>
                    <AnswerText text={t.answer.unused} />
                  </>
                )}
              </div>
            ))}
          </div>
        )}
        {proposal && proposal.answer.problems.length > 0 && (
          <div className="error-text">
            {proposal.answer.corrected ? "The answer still has problems after one correction:" : "The answer has problems:"}
            <ul>
              {proposal.answer.problems.map((p, i) => <li key={i}>{p}</li>)}
            </ul>
          </div>
        )}
        {result && proposal !== last && <p className="muted small">From an earlier answer:</p>}
        {result && !size && <p className="small">The graph already writes this command.</p>}
        {result?.mode === "merge" && size > 0 && <ChangeList list={result.changes} />}
        {result && <Notes notes={result.notes} />}
        <textarea
          autoFocus
          rows={3}
          value={text}
          disabled={!!phase}
          placeholder={last ? "Answer or ask for something else" : merge ? "What should change? For example: make the file half as big, keep the 5.1 audio" : "What should the command do?"}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              void ask();
            }
          }}
        />
        {!last && failedLog && (
          <label className="ask-ai-log">
            <input type="checkbox" checked={withLog} onChange={(e) => setWithLog(e.target.checked)} />
            Send the log of the failed job {lastJob.seq}
          </label>
        )}
        {!last && (
          <details>
            <summary className="small">What is sent</summary>
            <pre className="answer">{prompt}</pre>
          </details>
        )}
        {broken && <p className="error-text">{broken}</p>}
        {error && <p className="error-text">{error}</p>}
        <div className="row end">
          {phase && <span className="spinner" aria-hidden="true" />}
          {phase && <span className="muted small" role="status">{PHASES[phase]}… {seconds} s</span>}
          <span className="spacer" />
          <button disabled={phase === "checking"} onClick={phase ? stopClicked : onClose}>{phase && phase !== "checking" ? "Stop" : "Close"}</button>
          <button className={size ? "" : "primary"} disabled={!!phase || !text.trim() || !!broken} onClick={() => void ask()} title="Ctrl+Enter">Ask</button>
          {result && size > 0 && (
            <button className="primary" disabled={!!phase} onClick={() => void apply()}>{applyLabel(result.mode, size)}</button>
          )}
        </div>
      </div>
    </div>
  );
}

/** The answer as written, with its ``` code blocks set apart, and a button that copies all of it. */
function AnswerText({ text }: { text: string }) {
  const parts = text.replace(/\r\n/g, "\n").split(/^```[^\n]*\n?/m);
  return (
    <div className="ask-ai-answer">
      <CopyButton text={text} title="Copy the whole answer" />
      {parts.map((p, i) => p.trim() && (i % 2 ? <pre key={i} className="answer code">{p.trim()}</pre> : <pre key={i} className="answer">{p.trim()}</pre>))}
    </div>
  );
}
