import { readFileSync } from "node:fs";
import { writeFileAtomicSync } from "@future-agi/omega-core";
import type { IssueStatus, QueueItem } from "./issue-queue.ts";

export interface NightState {
  readonly version: 1;
  readonly runId: string;
  /** ISO 8601 time the night began; kept across restarts. */
  readonly startedAt: string;
  readonly queue: readonly QueueItem[];
}

/** The state file exists but cannot be used. The file is left untouched for a person to look at. */
export class InvalidStateFileError extends Error {
  override readonly name = "InvalidStateFileError";

  constructor(filePath: string, reason: string, options?: ErrorOptions) {
    super(`State file ${filePath} is invalid: ${reason}`, options);
  }
}

export class StateFile {
  readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  /**
   * Returns undefined only when the file does not exist. An unusable file throws every time, so a
   * restart can never mistake lost state for a new night.
   */
  load(): NightState | undefined {
    let text: string;
    try {
      text = readFileSync(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }

    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch (error) {
      throw new InvalidStateFileError(this.path, "not valid JSON", { cause: error });
    }
    const problem = findProblem(value);
    if (problem) throw new InvalidStateFileError(this.path, problem);
    return value as NightState;
  }

  /** Temp file, fsync, rename: a kill at any moment leaves the old or the new file, never a partial one. */
  save(state: NightState): void {
    const problem = findProblem(state);
    if (problem) throw new InvalidStateFileError(this.path, problem);
    writeFileAtomicSync(this.path, `${JSON.stringify(state, null, 2)}\n`);
  }
}

const STATUSES: readonly IssueStatus[] = ["pending", "in_progress", "done", "needs_human"];
const ISSUE_TEXT_FIELDS = ["key", "rule", "severity", "component", "message"] as const;

function findProblem(value: unknown): string | undefined {
  if (!isRecord(value)) return "not an object";
  if (value["version"] !== 1) return `unsupported version ${JSON.stringify(value["version"])}`;
  if (typeof value["runId"] !== "string" || value["runId"] === "") return "runId is missing";
  if (typeof value["startedAt"] !== "string" || Number.isNaN(Date.parse(value["startedAt"]))) {
    return "startedAt is not a date";
  }
  if (!Array.isArray(value["queue"])) return "queue is not an array";
  const index = value["queue"].findIndex((item: unknown) => !isQueueItem(item));
  return index === -1 ? undefined : `queue[${index}] is malformed`;
}

function isQueueItem(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const { issue, status, rejections, lastRejectionReason } = value;
  return (
    isRecord(issue) &&
    ISSUE_TEXT_FIELDS.every((field) => typeof issue[field] === "string") &&
    issue["key"] !== "" &&
    (issue["line"] === undefined || Number.isInteger(issue["line"])) &&
    STATUSES.some((known) => known === status) &&
    typeof rejections === "number" &&
    Number.isInteger(rejections) &&
    rejections >= 0 &&
    (lastRejectionReason === undefined || typeof lastRejectionReason === "string")
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
