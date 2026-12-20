import { readFileSync } from "node:fs";
import { writeFileAtomicSync } from "@future-agi/omega-core";
import type { IssueStatus, QueueItem } from "./issue-queue.ts";

/** What a whole night was asked to do and where it stands. Saved before it starts, so a restart keeps the same end. */
export interface NightPlan {
  /** The run this plan belongs to. A later one-issue run keeps the plan, so the report can still be rebuilt. */
  readonly runId: string;
  readonly plannedEnd: string;
  readonly checkMinutes: number;
  readonly costLimitUsd: number;
  readonly nextCheck: string;
  readonly outOfScope: readonly { readonly key: string; readonly reason: string }[];
}

/** The branch night/combined: passed fixes on top of `base`, each kept or left out for a reason. */
export interface Combined {
  readonly base: string;
  /** The last commit at which the tests passed. */
  readonly tip: string;
  readonly fixes: readonly CombinedFix[];
}

export interface CombinedFix {
  readonly key: string;
  /** Why the fix is not in the branch. */
  readonly leftOut?: string;
  /** The entry is about the rework, not the first fix. */
  readonly rework?: true;
}

/** The reasons for leaving out a fix that a rework can help with. */
export const CONFLICT = "It conflicts with a fix that is already in night/combined";
export const CLASH = "Together with the fixes already in night/combined, it breaks the tests.";

/** Whether a fix was left out for such a reason. It reads the text, so it also works for what older nights saved. */
export function clashes(leftOut: string): boolean {
  return leftOut === CONFLICT || leftOut.startsWith(CLASH);
}

export interface NightState {
  readonly version: 1;
  readonly runId: string;
  /** ISO 8601 time the night began; kept across restarts. */
  readonly startedAt: string;
  readonly queue: readonly QueueItem[];
  readonly night?: NightPlan;
  readonly combined?: Combined;
  /** The GitHub repository whose pull requests this state is about. Missing without a gate. */
  readonly repository?: string;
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
  if (index !== -1) return `queue[${index}] is malformed`;
  if (value["repository"] !== undefined && typeof value["repository"] !== "string") return "repository is malformed";
  if (value["night"] !== undefined && !isPlan(value["night"])) return "night is malformed";
  return value["combined"] === undefined || isCombined(value["combined"]) ? undefined : "combined is malformed";
}

function isPlan(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value["runId"] === "string" &&
    ["plannedEnd", "nextCheck"].every((field) => !Number.isNaN(Date.parse(String(value[field])))) &&
    ["checkMinutes", "costLimitUsd"].every((field) => typeof value[field] === "number" && value[field] > 0) &&
    Array.isArray(value["outOfScope"])
  );
}

function isCombined(value: unknown): boolean {
  return isRecord(value) && typeof value["base"] === "string" && typeof value["tip"] === "string" && Array.isArray(value["fixes"]);
}

function isQueueItem(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const { issue, status, rejections, lastRejectionReason, rework, pull } = value;
  return (
    isRecord(issue) &&
    ISSUE_TEXT_FIELDS.every((field) => typeof issue[field] === "string") &&
    issue["key"] !== "" &&
    (issue["line"] === undefined || Number.isInteger(issue["line"])) &&
    STATUSES.some((known) => known === status) &&
    typeof rejections === "number" &&
    Number.isInteger(rejections) &&
    rejections >= 0 &&
    (lastRejectionReason === undefined || typeof lastRejectionReason === "string") &&
    (rework === undefined || (isRecord(rework) && typeof rework["reason"] === "string" && [undefined, "passed", "covered", "failed"].includes(rework["result"] as string | undefined))) &&
    (pull === undefined || isPull(pull))
  );
}

function isPull(value: unknown): boolean {
  return (
    isRecord(value) &&
    Array.isArray(value["commits"]) &&
    value["commits"].length > 0 &&
    value["commits"].every((commit) => typeof commit === "string") &&
    typeof value["inspector"] === "string" &&
    !Number.isNaN(Date.parse(String(value["since"]))) &&
    ["pushing", "analysis", "merging", "confirming"].includes(String(value["stage"])) &&
    (value["number"] === undefined ? value["stage"] === "pushing" : Number.isInteger(value["number"])) &&
    (value["stage"] !== "confirming" || typeof value["merge"] === "string")
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
