import { closeSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** One event. Fields that do not apply are null, so every line has the same shape. */
export interface LogEvent {
  readonly event:
    | "run_started" | "run_finished" | "run_interrupted" | "run_resumed" | "step"
    /** A whole night: waiting, proof of life, lost time, SonarQube checks and trouble. */
    | "wait_started" | "wait_ended" | "alive" | "gap" | "check" | "failure" | "leftover" | "cost_limit" | "night_ended";
  readonly issueKey: string | null;
  /** Set when an agent ran, or was cut off, so every such entry counts towards the cost. */
  readonly agent: "fixer" | "inspector" | null;
  readonly step: "pick" | "fix" | "inspect" | "record" | "combine"
    /** With a gate: the pull request, what SonarQube Cloud says about it and about main after the merge. */
    | "push" | "pull_request" | "gate" | "merge" | "confirm" | "close" | null;
  readonly result: "ok" | "error" | "passed" | "rejected" | "needs_human" | "left_out" | "trouble" | "stopped" | "confirmed" | "still_open" | null;
  /** The exact cost. Null means it is not fully known, which is not the same as 0. */
  readonly costUsd: number | null;
  /** The part of the cost that is known when `costUsd` is null. */
  readonly costMinUsd?: number;
  /** Why a wait started or ended, or what kind of trouble it was. */
  readonly reason?: string;
  /** On a gap: when the lost time began. It ended at `time`. */
  readonly from?: string;
  /** On a check: how many new issues were queued. */
  readonly added?: number;
  /** On a step: which attempt at the issue it belongs to, from 1. A rework counts as one more. */
  readonly attempt?: number;
  /** The entry belongs to the rework of a fix that could not be combined. */
  readonly rework?: true;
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
    const { event: name, issueKey = null, agent = null, step = null, result = null, costUsd = null, ...details } = event;
    for (const cost of [costUsd ?? 0, details.costMinUsd ?? 0]) {
      if (!(Number.isFinite(cost) && cost >= 0)) throw new RangeError(`A cost must be a finite number of 0 or more, got ${cost}`);
    }
    const entry: LogEntry = {
      time: this.#now().toISOString(),
      runId: this.#runId,
      event: name,
      issueKey,
      agent,
      step,
      result,
      costUsd,
      ...details,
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
    return this.entries().some(matches);
  }

  /** When this run last logged something. */
  lastTime(): string | undefined {
    return this.entries().at(-1)?.time;
  }

  /** Everything this run logged so far. */
  entries(): LogEntry[] {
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
    const entry = parseLogLine(line);
    if (entry) entries.push(entry);
    else unreadableLines.push(index + 1);
  }
  return { entries, unreadableLines };
}

/** One line as an entry, or undefined when it is not a JSON object. */
export function parseLogLine(line: string): LogEntry | undefined {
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
