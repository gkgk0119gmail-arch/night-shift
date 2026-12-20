import type { CheckpointFile } from "./checkpoint-file.ts";
import type { ChildProcesses } from "./child-processes.ts";
import type { Gate } from "./gate.ts";
import type { IssueQueue, QueueItem } from "./issue-queue.ts";
import type { LogEvent, NightLog } from "./night-log.ts";
import type { TargetConfig } from "./target-config.ts";
import type { TargetRepo } from "./target-repo.ts";
import type { TirionAgents } from "./tirion-agents.ts";

/**
 * Work stopped for a reason that is not the issue's fault. The checkpoint stays, so the same step runs again later.
 * `analysis` is a normal wait for SonarQube Cloud, `late` one that takes too long.
 */
export class HeldError extends Error {
  override readonly name = "HeldError";
  readonly kind: "trouble" | "stopped" | "cost_limit" | "analysis" | "late";

  constructor(kind: HeldError["kind"], message: string) {
    super(message);
    this.kind = kind;
  }
}

/** GitHub or SonarQube Cloud could not be used. It says nothing about a fix. */
export class OutageError extends Error {
  override readonly name = "OutageError";
  readonly service: "GitHub problem" | "SonarQube problem";

  constructor(service: OutageError["service"], message: string) {
    super(message);
    this.service = service;
  }
}

export interface Night {
  readonly config: TargetConfig;
  readonly repo: TargetRepo;
  readonly agents: TirionAgents;
  readonly children: ChildProcesses;
  readonly checkpoint: CheckpointFile;
  readonly queue: IssueQueue;
  readonly log: NightLog;
  /** Saves the queue; called after each change to it. */
  readonly save: () => void;
  /** Stops the work when it fires. */
  readonly signal?: AbortSignal | undefined;
  /** Called before each agent starts. It throws when none may start. */
  readonly beforeAgent?: () => void;
  /** The tip of night/combined, where a rework starts. Without it a rework starts from the base branch. */
  readonly combinedTip?: () => string;
  /** Set when fixes go through pull requests and SonarQube Cloud's quality gate instead of night/combined. */
  readonly gate?: Gate | undefined;
}

export function current(night: Night, key: string): QueueItem {
  const item = night.queue.get(key);
  if (!item) throw new Error(`Issue ${key} is not in the queue`);
  return item;
}

/** Which attempt an issue is on, from 1. A rework comes after the attempt that passed. */
export function attemptOf({ rejections, rework }: QueueItem): number {
  return rejections + (rework ? 2 : 1);
}

export function logStep(night: Night, issueKey: string, step: NonNullable<LogEvent["step"]>, entry: Partial<LogEvent>): void {
  const item = current(night, issueKey);
  night.log.write({ attempt: attemptOf(item), ...(item.rework ? { rework: true } : {}), ...entry, event: "step", issueKey, step });
}

/** Runs work that needs GitHub or SonarQube Cloud. An outage or a stop is thrown as held, so it never counts against the issue. */
export async function withOutside<T>(night: Night, issueKey: string | null, step: NonNullable<LogEvent["step"]>, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof OutageError)) throw error;
    await new Promise((resolve) => setImmediate(resolve)); // Ctrl-C also hits gh and git, and their error arrives before the signal.
    if (night.signal?.aborted) throw new HeldError("stopped", error.message);
    const entry = { result: "trouble", reason: error.service, message: error.message } as const;
    if (issueKey === null) night.log.write({ ...entry, event: "step", step });
    else logStep(night, issueKey, step, entry);
    throw new HeldError("trouble", `${error.service}: ${error.message}`);
  }
}
