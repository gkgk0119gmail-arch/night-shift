import { closeSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** One event. Fields that do not apply are null, so every line has the same shape. */
export interface LogEvent {
  readonly event: "run_started" | "run_finished" | "run_interrupted" | "run_resumed" | "step";
  readonly issueKey: string | null;
  readonly agent: "fixer" | "inspector" | null;
  readonly step: "pick" | "fix" | "inspect" | "record" | null;
  readonly result: "ok" | "error" | "passed" | "rejected" | "needs_human" | null;
  /** Null means no cost was reported, which is not the same as 0. */
  readonly costUsd: number | null;
  /** On a step: which attempt at the issue it belongs to, from 1. */
  readonly attempt?: number;
  readonly message?: string;
}

export interface LogEntry extends LogEvent {
  readonly time: string;
  readonly runId: string;
}

/** Append-only JSONL log, one event per line. Each line is on disk before `write` returns. */
export class NightLog {
  readonly path: string;
  readonly #runId: string;
  readonly #now: () => Date;

  constructor(path: string, runId: string, now: () => Date = () => new Date()) {
    this.path = path;
    this.#runId = runId;
    this.#now = now;
  }

  write(event: Partial<LogEvent> & Pick<LogEvent, "event">): LogEntry {
    const { costUsd = null } = event;
    if (costUsd !== null && !(Number.isFinite(costUsd) && costUsd >= 0)) {
      throw new RangeError(`costUsd must be a finite number of 0 or more, got ${costUsd}`);
    }
    const entry: LogEntry = {
      time: this.#now().toISOString(),
      runId: this.#runId,
      event: event.event,
      issueKey: event.issueKey ?? null,
      agent: event.agent ?? null,
      step: event.step ?? null,
      result: event.result ?? null,
      costUsd,
      ...(event.attempt === undefined ? {} : { attempt: event.attempt }),
      ...(event.message === undefined ? {} : { message: event.message }),
    };

    mkdirSync(dirname(this.path), { recursive: true });
    const fd = openSync(this.path, "a+", 0o600);
    try {
      // After a kill mid-write, start a new line so this entry does not join the torn one.
      writeFileSync(fd, `${endsMidLine(fd) ? "\n" : ""}${JSON.stringify(entry)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return entry;
  }

  /** Whether this run already logged a matching entry. */
  has(matches: (entry: LogEntry) => boolean): boolean {
    return this.#entries().some(matches);
  }

  /** When this run last logged something. */
  lastTime(): string | undefined {
    return this.#entries().at(-1)?.time;
  }

  #entries(): LogEntry[] {
    return readNightLog(this.path).entries.filter((entry) => entry.runId === this.#runId);
  }
}

export interface LogContents {
  readonly entries: LogEntry[];
  /** 1-based numbers of lines that are not valid JSON objects, such as one torn by a kill. */
  readonly unreadableLines: number[];
}

/** Reads a log. A missing file reads as empty; unreadable lines are reported, never hidden. */
export function readNightLog(path: string): LogContents {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { entries: [], unreadableLines: [] };
    throw error;
  }

  const entries: LogEntry[] = [];
  const unreadableLines: number[] = [];
  for (const [index, line] of text.split("\n").entries()) {
    if (line === "") continue;
    const entry = parseLine(line);
    if (entry) entries.push(entry);
    else unreadableLines.push(index + 1);
  }
  return { entries, unreadableLines };
}

function parseLine(line: string): LogEntry | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as LogEntry) : undefined;
  } catch {
    return undefined;
  }
}

function endsMidLine(fd: number): boolean {
  const { size } = fstatSync(fd);
  if (size === 0) return false;
  const last = Buffer.alloc(1);
  readSync(fd, last, 0, 1, size - 1);
  return last[0] !== 0x0a;
}
