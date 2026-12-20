import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { parseLogLine, type LogEntry } from "./night-log.ts";

const WIDTHS = { time: 14, issue: 20, agent: 9, cost: 7 };
const GAP = "  ";
/** The columns beside "what happened", with the gaps. */
const FIXED_WIDTH = Object.values(WIDTHS).reduce((sum, width) => sum + width + GAP.length, 0);

export const DEFAULT_WIDTH = 140;

/** One log line as plain, aligned text: local time, issue, agent, what happened, cost. */
export function formatLogLine(line: string, width = DEFAULT_WIDTH): string {
  const entry = parseLogLine(line);
  return entry ? columns(localTime(entry.time), entry.issueKey ?? "", entry.agent ?? "", whatHappened(entry), costOf(entry), width) : columns("?", "", "", "unreadable line, probably cut off by a kill", "", width);
}

export function logHeader(width = DEFAULT_WIDTH): string {
  return columns("time", "issue", "agent", "what happened", "cost", width);
}

function columns(time: string, issue: string, agent: string, what: string, cost: string, width: number): string {
  const room = Math.max(30, width - FIXED_WIDTH);
  const text = plain(what);
  const short = text.length > room ? `${text.slice(0, room - 1)}…` : text;
  const { time: t, issue: i, agent: a, cost: c } = WIDTHS;
  return [plain(time).padEnd(t), plain(issue).padEnd(i), plain(agent).padEnd(a), short.padEnd(room), cost.padStart(c)].join(GAP).trimEnd();
}

function whatHappened({ event, step, result, reason, attempt = 1, rework, message }: LogEntry): string {
  const name = event === "step" ? (step ?? "step").replaceAll("_", " ") : String(event).replaceAll("_", " ");
  const details = [
    ...(result === null || result === undefined ? [] : [result.replaceAll("_", " ")]),
    ...(rework ? ["(rework)"] : attempt > 1 ? [`(try ${attempt})`] : []),
    ...(reason === undefined ? [] : [`[${reason}]`]),
  ];
  const text = message
    ?.replace(/\b([0-9a-f]{7})[0-9a-f]{33}\b/g, "$1")
    .replace(/\b\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g, localTime); // Times inside the text are UTC in the log.
  return `${[name, ...details].join(" ")}${text ? `: ${text}` : ""}`;
}

/** Empty when no agent ran. A plus means that part of the cost is unknown. */
function costOf({ agent, costUsd, costMinUsd = 0 }: LogEntry): string {
  if (agent === null) return "";
  return typeof costUsd === "number" ? `$${costUsd.toFixed(2)} ` : `$${costMinUsd.toFixed(2)}+`;
}

function localTime(time: string): string {
  const date = new Date(time);
  if (Number.isNaN(date.getTime())) return "?";
  const two = (part: number) => String(part).padStart(2, "0");
  return `${two(date.getMonth() + 1)}-${two(date.getDate())} ${[date.getHours(), date.getMinutes(), date.getSeconds()].map(two).join(":")}`;
}

/** Log text can come from a model or a test run, so it must not reach the terminal with control characters. */
function plain(text: string): string {
  return text.replace(/[\p{C}\s]+/gu, " ").trim();
}

/** Reads what was appended to a file since the last time. It opens the file for reading only. */
export class AppendedLines {
  readonly #path: string;
  #offset = 0;
  #partial = "";
  #decoder = new StringDecoder("utf8");

  constructor(path: string) {
    this.#path = path;
  }

  /** The new complete lines. A missing file has none. */
  next(): string[] {
    let fd: number;
    try {
      fd = openSync(this.#path, "r");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    try {
      const { size } = fstatSync(fd);
      if (size < this.#offset) throw new Error(`${this.#path} became shorter, so it is not the same log any more`);
      const bytes = Buffer.alloc(size - this.#offset);
      const read = readSync(fd, bytes, 0, bytes.length, this.#offset);
      this.#offset += read;
      const lines = (this.#partial + this.#decoder.write(bytes.subarray(0, read))).split("\n");
      this.#partial = lines.pop() ?? "";
      return lines.filter((line) => line !== "");
    } finally {
      closeSync(fd);
    }
  }

  /** The end of the file when it stops in the middle of a line. */
  rest(): string {
    return this.#partial;
  }
}
