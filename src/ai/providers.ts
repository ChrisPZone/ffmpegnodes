// The AI services "Ask AI…" can talk to: addresses, request bodies and answers. Pure; the request
// itself is made in Rust (src-tauri/src/ai.rs), which also adds the token.

/** "openai" is the chat completions API most services and local servers offer. */
export type AiProtocol = "anthropic" | "openai";
export type AiProviderId = "anthropic" | "openai" | "openrouter" | "ollama" | "lmstudio" | "other";

/** Saved in the settings. The token is not part of it: it is in the system keychain, per server. */
export interface AiSettings {
  provider: AiProviderId;
  url: string;
  model: string;
}

export interface AiProvider {
  id: AiProviderId;
  label: string;
  protocol: AiProtocol;
  url: string;
  /** Filled in when the service is picked. */
  model: string;
  /** Runs on this computer and needs no token. */
  local?: boolean;
}

export const AI_PROVIDERS: AiProvider[] = [
  { id: "anthropic", label: "Anthropic (Claude)", protocol: "anthropic", url: "https://api.anthropic.com", model: "claude-opus-5-6" },
  { id: "openai", label: "OpenAI", protocol: "openai", url: "https://api.openai.com/v1", model: "" },
  { id: "openrouter", label: "OpenRouter", protocol: "openai", url: "https://openrouter.ai/api/v1", model: "" },
  { id: "ollama", label: "Ollama (local)", protocol: "openai", url: "http://localhost:11434/v1", model: "", local: true },
  { id: "lmstudio", label: "LM Studio (local)", protocol: "openai", url: "http://localhost:1234/v1", model: "", local: true },
  { id: "other", label: "Other (OpenAI-compatible)", protocol: "openai", url: "", model: "" },
];

export const aiProvider = (id: string | undefined): AiProvider => AI_PROVIDERS.find((p) => p.id === id) ?? AI_PROVIDERS[AI_PROVIDERS.length - 1];

export const aiReady = (s: AiSettings | undefined): s is AiSettings => !!s && !!s.url.trim() && !!s.model.trim();

export interface AiMessage {
  role: "user" | "assistant";
  /** Text, or for an answer the content exactly as the service sent it (Claude's thinking blocks belong to the conversation). */
  content: unknown;
}

export interface AiReply {
  text: string;
  /** Appended to the conversation as it is. */
  message: AiMessage;
}

/** The address the paths are added to, also when the whole endpoint was pasted. */
function baseUrl(protocol: AiProtocol, url: string): string {
  const u = url.trim().replace(/\/+$/, "");
  if (protocol === "anthropic") return u.replace(/\/v1(\/messages)?$/, "");
  const base = u.replace(/\/(chat\/completions|models)$/, "");
  // a bare host: the API is under /v1 on every such server
  return /^https?:\/\/[^/]+$/.test(base) ? `${base}/v1` : base;
}

export const chatUrl = (p: AiProtocol, url: string) => `${baseUrl(p, url)}${p === "anthropic" ? "/v1/messages" : "/chat/completions"}`;
export const modelsUrl = (p: AiProtocol, url: string) => `${baseUrl(p, url)}${p === "anthropic" ? "/v1/models?limit=1000" : "/models"}`;

/** On this computer or in the local network. */
function isLocalHost(host: string): boolean {
  if (host.startsWith("[")) return host === "[::1]" || /^\[(f[cd]|fe[89ab])[0-9a-f]{0,2}:/.test(host);
  return host === "localhost" || /^(127|10)\.\d+\.\d+\.\d+$/.test(host) || /^192\.168\.\d+\.\d+$/.test(host) || /^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(host) || host.endsWith(".local") || !host.includes(".");
}

function parsed(url: string): URL | undefined {
  try {
    return new URL(url.trim());
  } catch {
    return undefined;
  }
}

/** Unencrypted and not local: the token could be read on the way. */
export function isInsecure(url: string): boolean {
  const u = parsed(url);
  return u?.protocol === "http:" && !isLocalHost(u.hostname);
}

/** Why an address can't be saved (it goes to localStorage, so it must not hold a password). */
export function addressError(url: string): string | undefined {
  const u = parsed(url);
  if (!u || !/^https?:$/.test(u.protocol) || !u.hostname) return "The address must start with https:// or http://.";
  if (u.username || u.password) return "Put the token in its own field, not in the address.";
  return undefined;
}

/** The JSON of a chat request. No sampling settings: current models reject them. */
export function chatBody(protocol: AiProtocol, model: string, messages: AiMessage[]): string {
  // Claude's API needs a limit; it includes thinking. The others use their own.
  return JSON.stringify({ model: model.trim(), ...(protocol === "anthropic" ? { max_tokens: 16000 } : {}), messages });
}

interface ErrorBody {
  error?: { message?: string } | string;
  message?: string;
}

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

/** What went wrong, for a status other than 2xx. */
export function httpError(status: number, body: string): string {
  const j = parseJson(body) as ErrorBody | undefined;
  const said = (typeof j?.error === "string" ? j.error : j?.error?.message) ?? j?.message;
  const detail = said ? ` ${String(said).trim().slice(0, 400)}` : "";
  if (status === 401 || status === 403) return `The service didn't accept the token (${status}).${detail}`;
  if (status === 404) return `The address or the model was not found (404).${detail}`;
  if (status === 429) return `Too many requests, or no credit left (429).${detail}`;
  if (status >= 300 && status < 400) return `The address redirects somewhere else (${status}). Set the final address in the AI setup.`;
  if (status >= 500) return `The service has a problem (${status}). Try again later.${detail}`;
  return `The service refused the request (${status}).${detail}`;
}

const NOT_AN_API = "The answer is not from a chat API. Check the address in the AI setup.";
const TOO_LONG = "The answer was cut off because it got too long. Ask for a smaller change or use another model.";
const DECLINED = "The model declined to answer this request.";

/** Text parts of a content list; a plain string is returned as it is. */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((b: { type?: string; text?: string }) => (b?.type === "text" && typeof b.text === "string" ? [b.text] : [])).join("");
}

/** Some local models write their reasoning into the answer; a command in there is not the answer. */
const withoutThinking = (t: string) => t.replace(/^\s*<think(ing)?>[\s\S]*?<\/think(ing)?>/i, "").trim();

/** Reads the answer; throws with a short message when there is none. */
export function parseReply(protocol: AiProtocol, status: number, body: string): AiReply {
  if (status < 200 || status >= 300) throw new Error(httpError(status, body));
  const j = parseJson(body) as
    | { content?: unknown; stop_reason?: string; choices?: { message?: { content?: unknown; refusal?: string | null }; finish_reason?: string }[]; error?: unknown }
    | undefined;
  const choice = j?.choices?.[0];
  const content = protocol === "anthropic" ? j?.content : choice?.message?.content;
  // OpenRouter reports a failed model with status 200
  if (j?.error && !content) throw new Error(httpError(500, body));
  if (!j || (protocol === "anthropic" ? !Array.isArray(content) : !choice)) throw new Error(NOT_AN_API);
  const stop = protocol === "anthropic" ? j.stop_reason : choice?.finish_reason;
  if (stop === "refusal" || stop === "content_filter" || choice?.message?.refusal) throw new Error(DECLINED);
  if (stop === "max_tokens" || stop === "length" || stop === "model_context_window_exceeded") throw new Error(TOO_LONG);
  const text = withoutThinking(textOf(content));
  if (!text) throw new Error("The model sent an empty answer. Try again or use another model.");
  return { text, message: { role: "assistant", content } };
}

/** Model names of a models list (both APIs: { data: [{ id }] }), sorted. */
export function parseModels(status: number, body: string): string[] {
  if (status < 200 || status >= 300) throw new Error(httpError(status, body));
  const data = (parseJson(body) as { data?: { id?: unknown }[] } | undefined)?.data;
  if (!Array.isArray(data)) throw new Error(NOT_AN_API);
  return data.flatMap((m) => (typeof m?.id === "string" ? [m.id] : [])).sort();
}
