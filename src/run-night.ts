import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { CheckpointFile } from "./checkpoint-file.ts";
import { ChildProcesses } from "./child-processes.ts";
import { IssueQueue, type Issue, type QueueItem } from "./issue-queue.ts";
import { nextStep, processNextIssue } from "./issue-workflow.ts";
import { takeNightLock } from "./night-lock.ts";
import { NightLog } from "./night-log.ts";
import { StateFile } from "./state-file.ts";
import { loadTargetConfig } from "./target-config.ts";
import { TargetRepo } from "./target-repo.ts";
import { TirionAgents, type TirionAgentsOptions } from "./tirion-agents.ts";

export interface NightOptions {
  readonly configPath: string;
  readonly stateDir: string;
  readonly logPath: string;
  /** Issues to add to the queue. Known ones are ignored. */
  readonly issues: readonly Issue[];
  readonly agents?: TirionAgentsOptions;
}

/**
 * One run: works on the next issue until it is done or needs a person, then ends. When the previous
 * run was killed, this continues it under the same run id.
 */
export async function runNight(options: NightOptions): Promise<QueueItem | undefined> {
  const { configPath, stateDir, logPath, issues } = options;
  const unlock = takeNightLock(join(stateDir, "night.lock"));
  try {
    const state = new StateFile(join(stateDir, "night.json"));
    const saved = state.load();
    // The log decides whether the last run ended, so a kill right after its last line does not reopen it.
    const ended = saved !== undefined && new NightLog(logPath, saved.runId).has((entry) => entry.event === "run_finished");
    const { runId, startedAt } = saved && !ended ? saved : { runId: randomUUID(), startedAt: new Date().toISOString() };

    const log = new NightLog(logPath, runId);
    const checkpoint = new CheckpointFile(join(stateDir, "checkpoint.json"), runId);
    const children = new ChildProcesses(join(stateDir, "children"));
    if (ended) checkpoint.clear();
    const interruptedAt = checkpoint.load();

    const queue = new IssueQueue(saved?.queue);
    queue.add(issues);
    const save = () => state.save({ version: 1, runId, startedAt, queue: queue.items() });

    if (log.has((entry) => entry.event === "run_started")) {
      const step = interruptedAt ? nextStep(interruptedAt) : "pick";
      const issueKey = queue.items().find((item) => item.status === "in_progress")?.issue.key ?? null;
      log.write({ event: "run_interrupted", issueKey, step, message: `Found at restart. Last log entry: ${log.lastTime()}` });
      const stopped = await children.stopLeftovers(); // Before anything touches a worktree.
      const from = step ? `Continuing from ${step}` : "The last attempt was already recorded";
      const leftovers = stopped.length === 0 ? "" : `; stopped leftover ${stopped.join(", ")}`;
      log.write({ event: "run_resumed", issueKey, step, message: `${from}${leftovers}` });
      save();
    } else {
      await children.stopLeftovers();
      save();
      log.write({ event: "run_started" });
    }

    const config = loadTargetConfig(configPath);
    const repo = new TargetRepo(config.path, config.baseBranch);
    const agents = new TirionAgents(children, options.agents);
    try {
      const item = await processNextIssue({ config, repo, agents, children, checkpoint, queue, log, save });
      log.write({ event: "run_finished", result: "ok" });
      return item;
    } finally {
      agents.dispose();
    }
  } finally {
    unlock();
  }
}
