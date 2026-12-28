// One question to the AI: send it, check the command in the answer, and send its problems back once.
// Pure: the request and the check are passed in.
import type { AiMessage, AiReply } from "./providers";

export interface Checked<R> {
  /** What the command would do to the graph; none when there is no command or it can't be read. */
  result?: R;
  /** Why the command can't be used as it is, worded for the AI and the user. */
  problems: string[];
}

export interface Answer<R> extends Checked<R> {
  text: string;
  /** The conversation including the answers, for the next question. */
  messages: AiMessage[];
  /** The first answer had problems and the AI was asked to correct it. */
  corrected: boolean;
  /** The reply to the correction when the first answer was kept: it is part of the conversation. */
  unused?: string;
}

export function correction(problems: string[]): string {
  return ["ffmpegnodes can't use that command as it is:", ...problems.map((p) => `- ${p}`), "Please correct it and answer with the complete command in a code block again."].join("\n");
}

/**
 * Asks and returns the answer. A command with problems goes back once, with the problems. The better
 * of the two answers is returned: the second unless it has no usable command or more problems.
 */
export async function askAi<R>(
  messages: AiMessage[],
  send: (messages: AiMessage[]) => Promise<AiReply>,
  check: (text: string) => Promise<Checked<R>>,
  onCorrect?: () => void,
): Promise<Answer<R>> {
  const reply = await send(messages);
  const talk = [...messages, reply.message];
  const first: Answer<R> = { ...(await check(reply.text)), text: reply.text, messages: talk, corrected: false };
  if (!first.problems.length) return first;
  onCorrect?.();
  let second: Answer<R>;
  try {
    const ask: AiMessage[] = [...talk, { role: "user", content: correction(first.problems) }];
    const again = await send(ask);
    second = { ...(await check(again.text)), text: again.text, messages: [...ask, again.message], corrected: true };
  } catch (e) {
    // stopped by the user; anything else still leaves the first answer to look at
    if (String(e).includes("cancelled") || !first.result) throw e;
    return first;
  }
  const worse = (!second.result && !!first.result) || second.problems.length > first.problems.length;
  return worse && first.result ? { ...first, messages: second.messages, unused: second.text } : second;
}
