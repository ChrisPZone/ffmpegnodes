---
paths:
  - "src/ai/**"
  - "src/ui/AskAiDialog.tsx"
  - "src/ui/AiSetupDialog.tsx"
  - "src/ui/Review.tsx"
  - "src-tauri/src/ai.rs"
---

# Ask AI

- **"Ask AI…"** (toolbar, `src/ui/AskAiDialog.tsx`): sends `aiPrompt` (`src/ai/prompt.ts`, shared with Copy for AI) with the user's `request`, the graph's errors and the log end of a failed last job, and shows the answer in the review list of Paste command (`src/ui/Review.tsx`). Nothing is applied without "Apply changes", and nothing is ever run by itself. "What is sent" must show the first message exactly as it goes out.
  - `askAi` (`src/ai/ask.ts`, pure): one request, then `checkAnswer` (`src/ai/check.ts`): the command can't be read, the merge is `blocked`, or `validate` finds errors the graph didn't have. Such problems go back to the AI once (`correction`), never more often: every request can cost money. The better of the two answers is shown; when that is the first, the reply to the correction is shown too (`unused`), because it stays in the conversation. A `Checked` has a `result` only when it can be applied.
  - An answer without a command is fine (a question back). It leaves the last proposal in place. The user's next message continues the conversation, which ends when the dialog closes or the service changes. Answers are appended with the content as the service sent it (`AiReply.message`), because Claude's thinking blocks belong to the conversation.
  - With an Output in the graph the command is merged, else its nodes are added. A graph whose own command has a problem can't be merged into, so asking is off with the reason.
- **Services** (`src/ai/providers.ts`, pure): two protocols, Anthropic's Messages API and OpenAI-compatible chat completions, with a list of presets. URLs, bodies and answers are handled there; Rust only makes the HTTP request. No sampling settings (`temperature` …) and no OpenAI token limit: current models reject them or name them differently. `ANTHROPIC_VERSION` is in `ai.rs`.
- **Token** (`src-tauri/src/ai.rs`): stored in the system keychain (`keyring`) under the server's origin. `ai_request` looks it up by the server the request goes to and follows no redirects, so a token can't reach another server. Local addresses bypass the system proxy. `cancellable` covers the keychain lookup too, which can wait for the user. It can't be read back by the frontend (`ai_has_token` only), and must not end up in localStorage, project files, logs or error messages. Without a keychain it stays in memory until the app closes.
  - `Settings.ai` holds service, address and model only. Change it with `setAi`; `setSettings` also reloads ffmpeg capabilities.
  - `cargo test keychain -- --ignored` tests the real keychain with an entry of its own.
- **Browser preview**: `mockAi` in `src/ipc/mock.ts` answers. The words "question", "wrong", "error" and "slow" in a request try a question back, a correction, a refused token and stopping.
