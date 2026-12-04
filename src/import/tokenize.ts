// Command text → argv, the inverse of shellQuote's formatCommand. Understands the quoting and
// line continuations of POSIX shells, PowerShell and cmd, which is what pasted commands use.

export type PasteFlavor = "posix" | "windows";

export class CommandError extends Error {}

/** Which quoting rules a pasted command follows. A backslash only escapes in POSIX shells. */
export function detectFlavor(text: string): PasteFlavor {
  if (/\\\r?\n/.test(text)) return "posix";
  if (/[`^]\r?\n/.test(text)) return "windows";
  // C:\path or \\server\share outside quotes: Windows paths, so a backslash is literal
  if (/(^|[\s"'])([A-Za-z]:\\|\\\\[^\\\s])/.test(text)) return "windows";
  return "posix";
}

const PROGRAM = /^(?:.*[\\/])?ffmpeg(?:\.exe)?$/i;

/**
 * Splits a pasted ffmpeg command into its arguments, without the program name. Throws a
 * CommandError for pipes, `&&`, `;` and redirects, since only one ffmpeg command can be read.
 */
export function tokenize(text: string, flavor: PasteFlavor = detectFlavor(text)): string[] {
  const args: string[] = [];
  let cur = "";
  let started = false; // an empty quoted string is still an argument
  const push = () => {
    if (started) args.push(cur);
    cur = "";
    started = false;
  };
  let i = 0;
  const s = text;
  while (i < s.length) {
    const c = s[i];
    // line continuations
    if (flavor === "posix" && c === "\\" && (s[i + 1] === "\n" || (s[i + 1] === "\r" && s[i + 2] === "\n"))) {
      i += s[i + 1] === "\r" ? 3 : 2;
      continue;
    }
    if (flavor === "windows" && (c === "`" || c === "^") && (s[i + 1] === "\n" || (s[i + 1] === "\r" && s[i + 2] === "\n"))) {
      i += s[i + 1] === "\r" ? 3 : 2;
      continue;
    }
    if (/\s/.test(c)) {
      push();
      i++;
      continue;
    }
    if (c === "'") {
      started = true;
      i++;
      for (;;) {
        if (i >= s.length) throw new CommandError("A ' quote is not closed.");
        if (s[i] === "'") {
          // PowerShell: '' inside single quotes is one '
          if (flavor === "windows" && s[i + 1] === "'") {
            cur += "'";
            i += 2;
            continue;
          }
          i++;
          break;
        }
        cur += s[i++];
      }
      continue;
    }
    if (c === '"') {
      started = true;
      i++;
      for (;;) {
        if (i >= s.length) throw new CommandError('A " quote is not closed.');
        const d = s[i];
        if (d === '"') {
          // cmd: "" inside double quotes is one "
          if (flavor === "windows" && s[i + 1] === '"') {
            cur += '"';
            i += 2;
            continue;
          }
          i++;
          break;
        }
        // POSIX: \ escapes only $ ` " \ and newline inside double quotes
        if (flavor === "posix" && d === "\\" && i + 1 < s.length && '$`"\\\n'.includes(s[i + 1])) {
          if (s[i + 1] !== "\n") cur += s[i + 1];
          i += 2;
          continue;
        }
        // PowerShell: the backtick escapes inside double quotes
        if (flavor === "windows" && d === "`" && i + 1 < s.length) {
          const e = s[i + 1];
          cur += e === "n" ? "\n" : e === "t" ? "\t" : e;
          i += 2;
          continue;
        }
        cur += d;
        i++;
      }
      continue;
    }
    if (flavor === "posix" && c === "\\" && i + 1 < s.length) {
      started = true;
      cur += s[i + 1];
      i += 2;
      continue;
    }
    if (flavor === "windows" && (c === "`" || c === "^") && i + 1 < s.length && !/\s/.test(s[i + 1])) {
      started = true;
      cur += s[i + 1];
      i += 2;
      continue;
    }
    if (c === "|" || c === ";" || c === "<" || c === ">" || (c === "&" && s[i + 1] === "&")) {
      throw new CommandError("Paste one ffmpeg command only (no pipes, redirects, ; or &&).");
    }
    started = true;
    cur += c;
    i++;
  }
  push();
  // PowerShell's call operator and the program itself
  if (args[0] === "&") args.shift();
  if (args.length && PROGRAM.test(args[0])) args.shift();
  return args;
}
