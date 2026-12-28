import { describe, expect, it, vi } from "vitest";
import type { Graph, ProbeResult } from "../model/types";
import { buildImportGraph } from "../import/build";
import { findCommand, readCommand, type Review } from "../import/importCommand";
import { serialize } from "../serializer";
import { formatCommand } from "../serializer/shellQuote";
import { askAi, correction, type Checked } from "./ask";
import { checkAnswer } from "./check";
import { aiPrompt } from "./prompt";
import { addressError, chatBody, chatUrl, httpError, isInsecure, modelsUrl, parseModels, parseReply, type AiMessage, type AiReply } from "./providers";

const PROBE: ProbeResult = {
  format: { duration: "60", format_name: "matroska,webm" },
  streams: [
    { index: 0, codec_type: "video", codec_name: "h264", width: 1920, height: 1080, pix_fmt: "yuv420p", avg_frame_rate: "25/1" },
    { index: 1, codec_type: "audio", codec_name: "aac", sample_rate: "48000", channels: 2, channel_layout: "stereo" },
  ],
};
let ids = 0;
const newId = (kind: string) => `${kind}-${ids++}`;
const imported = (text: string): Graph => buildImportGraph(readCommand(text), { probes: [PROBE], help: {} }, newId).graph;
const files = { probe: async () => PROBE, filterHelp: async (name: string) => Promise.reject(new Error(`no help for ${name}`)) };
const check = (text: string, g: Graph) => checkAnswer(text, g, files, { newId });
const block = (cmd: string) => `Sure.\n\n\`\`\`bash\n${cmd}\n\`\`\`\n\nDone.`;

describe("providers", () => {
  it("adds the paths to every way an address is written", () => {
    for (const u of ["https://api.anthropic.com", "https://api.anthropic.com/", " https://api.anthropic.com/v1 ", "https://api.anthropic.com/v1/messages"]) expect(chatUrl("anthropic", u)).toBe("https://api.anthropic.com/v1/messages");
    for (const u of ["http://localhost:11434", "http://localhost:11434/v1/", "http://localhost:11434/v1/chat/completions", "http://localhost:11434/v1/models"]) {
      expect(chatUrl("openai", u)).toBe("http://localhost:11434/v1/chat/completions");
      expect(modelsUrl("openai", u)).toBe("http://localhost:11434/v1/models");
    }
    expect(chatUrl("openai", "https://openrouter.ai/api/v1")).toBe("https://openrouter.ai/api/v1/chat/completions");
  });

  it("warns about unencrypted addresses outside the local network", () => {
    for (const u of ["https://x.com", "http://localhost:1", "http://127.0.0.1:1", "http://[::1]:1", "http://192.168.1.5:1", "http://172.20.0.2", "http://nas:1", "http://nas.local", "http://[fd12::1]:1", "nonsense"]) expect(isInsecure(u), u).toBe(false);
    for (const u of ["http://api.example.com/v1", "http://172.32.0.1", "http://8.8.8.8", "http://127.0.0.1.example.com", "http://[2001:db8::1]:8000/v1"]) expect(isInsecure(u), u).toBe(true);
  });

  it("refuses addresses that can't be used or hold a password", () => {
    expect(addressError("https://x.com/v1")).toBeUndefined();
    for (const u of ["", "x.com", "file:///c:/x"]) expect(addressError(u), u).toMatch(/must start with/);
    expect(addressError("https://me:sk-1@x.com")).toMatch(/own field/);
  });

  it("writes a body without sampling settings", () => {
    const messages: AiMessage[] = [{ role: "user", content: "hi" }];
    expect(JSON.parse(chatBody("anthropic", " m ", messages))).toEqual({ model: "m", max_tokens: 16000, messages });
    expect(JSON.parse(chatBody("openai", "m", messages))).toEqual({ model: "m", messages });
  });

  it("reads both kinds of answers and keeps the content for the conversation", () => {
    const content = [{ type: "thinking", thinking: "", signature: "s" }, { type: "text", text: "a" }, { type: "text", text: "b" }];
    expect(parseReply("anthropic", 200, JSON.stringify({ content, stop_reason: "end_turn" }))).toEqual({ text: "ab", message: { role: "assistant", content } });
    const openai = (message: object, finish_reason = "stop") => JSON.stringify({ choices: [{ message, finish_reason }] });
    expect(parseReply("openai", 200, openai({ content: "x" })).text).toBe("x");
    expect(parseReply("openai", 200, openai({ content: "<think>```\nffmpeg -i a b\n```</think>\nanswer" })).text).toBe("answer");
    expect(() => parseReply("openai", 200, openai({ content: "x" }, "length"))).toThrow(/cut off/);
    expect(() => parseReply("anthropic", 200, JSON.stringify({ content: [], stop_reason: "refusal" }))).toThrow(/declined/);
    expect(() => parseReply("anthropic", 200, JSON.stringify({ content, stop_reason: "max_tokens" }))).toThrow(/cut off/);
    expect(() => parseReply("openai", 200, openai({ content: null }))).toThrow(/empty/);
    expect(() => parseReply("openai", 200, "<html>")).toThrow(/not from a chat API/);
    expect(() => parseReply("openai", 200, "null")).toThrow(/not from a chat API/);
    expect(() => parseReply("openai", 200, JSON.stringify({ error: { message: "no provider" } }))).toThrow(/no provider/);
  });

  it("explains failed requests", () => {
    expect(httpError(401, '{"error":{"message":"bad key"}}')).toBe("The service didn't accept the token (401). bad key");
    expect(httpError(404, '{"error":"model x not found"}')).toMatch(/not found \(404\)\. model x/);
    expect(httpError(429, "")).toMatch(/429/);
    expect(httpError(302, "")).toMatch(/redirects/);
    expect(httpError(502, "<html>")).toBe("The service has a problem (502). Try again later.");
    expect(parseModels(200, '{"data":[{"id":"b"},{"id":"a"},{}]}')).toEqual(["a", "b"]);
    expect(() => parseModels(200, "{}")).toThrow(/not from a chat API/);
  });
});

describe("findCommand", () => {
  it("tells a command from an answer without one", () => {
    expect(findCommand("Do you want stereo?")).toBeUndefined();
    expect(findCommand("ffmpeg can't do that. Use another tool.")).toBeUndefined();
    expect(findCommand("```\nls -l\n```")).toBeUndefined();
    expect(findCommand("```\r\nffmpeg -i a.mkv b.mkv\r\n```")).toBe("ffmpeg -i a.mkv b.mkv\n");
    expect(findCommand("Here:\n\nffmpeg -i a.mkv b.mkv\n\nIt copies.")).toBe("ffmpeg -i a.mkv b.mkv");
    expect(findCommand("ffmpeg -i a.mkv \\\n  -an b.mkv\nIt drops the audio.")).toBe("ffmpeg -i a.mkv \\\n  -an b.mkv");
  });
});

describe("askAi", () => {
  const start: AiMessage[] = [{ role: "user", content: "q" }];
  const reply = (text: string): AiReply => ({ text, message: { role: "assistant", content: [text] } });
  const run = (answers: (string | Error)[], problems: Record<string, Checked<string>>) => {
    const send = vi.fn(async (_: AiMessage[]) => {
      const a = answers.shift()!;
      if (a instanceof Error) throw a;
      return reply(a);
    });
    return { send, done: askAi(start, send, async (t) => problems[t]) };
  };

  it("asks once when the answer is fine or has no command", async () => {
    const { send, done } = run(["ok"], { ok: { result: "R", problems: [] } });
    expect(await done).toMatchObject({ result: "R", corrected: false, messages: [...start, { role: "assistant", content: ["ok"] }] });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("sends problems back once", async () => {
    const { send, done } = run(["bad", "worse"], { bad: { problems: ["p1"] }, worse: { problems: ["p2"] } });
    const r = await done;
    expect(r).toMatchObject({ text: "worse", problems: ["p2"], corrected: true });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0]).toEqual([...start, { role: "assistant", content: ["bad"] }, { role: "user", content: correction(["p1"]) }]);
    expect(r.messages).toHaveLength(4);
  });

  it("keeps the better answer", async () => {
    const usable = { result: "R", problems: ["p"] };
    expect(await run(["a", "b"], { a: usable, b: { problems: [] } }).done).toMatchObject({ text: "a", result: "R", unused: "b" });
    expect(await run(["a", "b"], { a: usable, b: { result: "S", problems: ["p", "q"] } }).done).toMatchObject({ text: "a" });
    expect(await run(["a", "b"], { a: usable, b: { result: "S", problems: [] } }).done).toMatchObject({ text: "b", problems: [] });
  });

  it("shows the first answer when the correction can't be sent, but stops when asked to", async () => {
    const usable = { result: "R", problems: ["p"] };
    expect(await run(["a", new Error("429")], { a: usable }).done).toMatchObject({ text: "a", corrected: false });
    await expect(run(["a", new Error("429")], { a: { problems: ["p"] } }).done).rejects.toThrow("429");
    await expect(run(["a", new Error("cancelled")], { a: usable }).done).rejects.toThrow("cancelled");
  });
});

describe("checkAnswer", () => {
  const graph = () => imported('ffmpeg -i in.mkv -vf scale=1280:-2 -c:v libx264 -crf 23 -c:a copy out.mp4');
  const own = (g: Graph) => formatCommand("ffmpeg", serialize(g, { instanceIds: true }).args, "posix");

  it("merges a good command", async () => {
    const g = graph();
    const r = await check(block(own(g).replace("23", "28")), g);
    expect(r.problems).toEqual([]);
    const m = r.result as Extract<Review, { mode: "merge" }>;
    expect(m.changes).toHaveLength(1);
    expect(serialize(m.graph).args.join(" ")).toMatch(/-crf\S* 28/);
  });

  it("reads a command outside a code block without the prose around it", async () => {
    const g = graph();
    const r = await check(`Here it's:\n\n${own(g).replace("23", "28")}\nThat's smaller.\n\nDone.`, g);
    expect(r.problems).toEqual([]);
    expect((r.result as Extract<Review, { mode: "merge" }>).changes).toHaveLength(1);
  });

  it("has no result when the command can't be merged", async () => {
    const g = graph();
    const r = await checkAnswer(block("ffmpeg -i other.mkv -c copy out.mp4"), g, { ...files, probe: async () => Promise.reject(new Error("no such file")) }, { newId });
    expect(r).toEqual({ problems: [expect.stringMatching(/other\.mkv/)] });
  });

  it("has nothing to say about an answer without a command", async () => {
    expect(await check("Which audio track?", graph())).toEqual({ problems: [] });
  });

  it("reports commands that can't be read or bring new errors", async () => {
    const g = graph();
    expect(await check(block("ffmpeg -i in.mkv"), g)).toEqual({ problems: ["The command has no output file."] });
    // Vorbis-only container
    const r = await check(block(own(g).replace(/out\.mp4/, "out.webm")), g);
    expect(r.result).toBeDefined();
    expect(r.problems.join()).toMatch(/webm/i);
  });

  it("doesn't blame the answer for errors the graph has already", async () => {
    const g = imported("ffmpeg -i in.mkv -vf scale=1280:-2 -c:v libx264 -crf 23 -c:a copy out.webm");
    expect((await check(block(own(g).replace("23", "28")), g)).problems).toEqual([]);
  });

  it("adds nodes when the graph has no Output", async () => {
    const r = await check(block("ffmpeg -i in.mkv -c copy out.mkv"), { nodes: [], edges: [] });
    expect(r).toMatchObject({ problems: [], result: { mode: "add" } });
  });
});

describe("aiPrompt for Ask AI", () => {
  it("ends with the request and lists problems and the log", () => {
    const g = imported("ffmpeg -i in.mkv -c copy out.mkv");
    const ser = serialize(g, { instanceIds: true });
    const t = aiPrompt({ args: ser.args, inputOrder: ser.inputOrder, graph: g, flavor: "posix", request: " smaller ", problems: ["P1"], log: ["L1", "L2"] });
    expect(t.endsWith("What I want: smaller")).toBe(true);
    expect(t).toContain("answer without a command");
    expect(t).toContain("Problems ffmpegnodes reports now:\n- P1");
    expect(t).toContain("```\nL1\nL2\n```");
  });

  it("works without a command", () => {
    const g = imported("ffmpeg -i in.mkv -c copy out.mkv");
    const t = aiPrompt({ args: [], inputOrder: [], graph: { nodes: g.nodes.filter((n) => n.data.kind === "input"), edges: [] }, flavor: "posix", request: "x" });
    expect(t).toContain("My graph has no command yet.");
    expect(t).toContain("Input 0: in.mkv");
    expect(t).not.toContain("Command:");
    expect(aiPrompt({ args: [], inputOrder: [], graph: { nodes: [], edges: [] }, flavor: "posix", request: "x" })).not.toContain("Input files");
  });
});
