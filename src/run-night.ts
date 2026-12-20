import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { CheckpointFile } from "./checkpoint-file.ts";
import { ChildProcesses, type Unproven } from "./child-processes.ts";
import { systemClock, type Clock } from "./clock.ts";
import { Gate } from "./gate.ts";
import { GitHub } from "./github.ts";
import { IssueQueue, type Issue, type QueueItem } from "./issue-queue.ts";
import { nextStep, processNextIssue } from "./issue-workflow.ts";
import { OutageError, type Night } from "./night.ts";
import { takeNightLock } from "./night-lock.ts";
import { NightLog } from "./night-log.ts";
import { SonarGate } from "./sonar-gate.ts";
import { StateFile, type Combined, type NightPlan, type NightState } from "./state-file.ts";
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
  readonly clock?: Clock;
  readonly signal?: AbortSignal;
  /** The gh executable. Used only with a gate. */
  readonly gh?: string;
  /** Reads one page of SonarQube Cloud's API for the gate. */
  readonly fetchSonar?: (url: URL) => Promise<unknown>;
}

/** One run, from start or resume to its last log line. */
export interface Shift extends Night {
  readonly clock: Clock;
  /** Set only for a whole night. */
  plan: NightPlan | undefined;
  combined: Combined | undefined;
  /** Processes that may be ours but were left alone. */
  readonly unproven: readonly Unproven[];
  /** What is saved right now. */
  readonly state: () => NightState;
}

const BEAT_MS = 30_000;
/** A beat this much too late means the Mac slept or the process stood still. */
const LATE_MS = 60_000;
const ALIVE_MS = 5 * 60_000;

/**
 * One run: works on the next issue until it is done or needs a person, then ends. When the previous
 * run was killed, this continues it under the same run id.
 */
export function runNight(options: NightOptions): Promise<QueueItem | undefined> {
  return withShift(options, undefined, processNextIssue);
}

/**
 * Takes the lock, loads or resumes the run, does `work`, and logs the end. `newPlan` makes it a whole
 * night; it is called only for a new one, and a resumed night keeps the plan it started with.
 */
export async function withShift<T>(
  options: NightOptions,
  newPlan: ((start: number, runId: string) => NightPlan) | undefined,
  work: (shift: Shift) => Promise<T>,
): Promise<T> {
  const { configPath, stateDir, logPath, issues, signal, clock = systemClock } = options;
  const unlock = takeNightLock(join(stateDir, "night.lock"));
  let stopBeats = () => {};
  try {
    const stateFile = new StateFile(join(stateDir, "night.json"));
    const saved = stateFile.load();
    const config = loadTargetConfig(configPath);
    const repo = new TargetRepo(config.path, config.baseBranch, config.gate !== undefined);
    if (config.gate && !newPlan) throw new Error("A config with a gate needs a whole night, because SonarQube Cloud takes its time");
    // Queues must not mix: one is about local branches, the other about pull requests of one repository.
    if (saved && saved.repository !== config.gate?.repository) {
      throw new Error(`${stateFile.path} belongs to ${saved.repository ?? "a target without a gate"}. Use another --state-dir`);
    }
    const gate = config.gate && new Gate(new GitHub(config.gate.repository, options.gh), new SonarGate(config.sonarProject, options.fetchSonar), repo, () => clock.now());
    try {
      gate?.verify(); // Before anything is written.
    } catch (error) {
      if (!(error instanceof OutageError)) throw error; // The night pauses and asks again before its first issue.
    }
    let beat = () => {};
    const openLog = (id: string) =>
      new NightLog(logPath, id, () => {
        beat(); // First, so lost time is logged before whatever comes after it.
        return new Date(clock.now());
      });

    // The log decides whether the last run ended, so a kill right after its last line does not reopen it.
    let ended = saved !== undefined && openLog(saved.runId).has((entry) => entry.event === "run_finished");
    if (saved && !ended) {
      const wasNight = saved.night?.runId === saved.runId;
      if (wasNight && !newPlan) throw new Error(`A night is in progress, planned until ${saved.night?.plannedEnd}. Continue it with: npm run night`);
      if (!wasNight && newPlan) {
        openLog(saved.runId).write({ event: "run_finished", result: "error", message: "Never finished; a whole night took over its queue" });
        ended = true;
      }
    }
    const resumed = saved !== undefined && !ended ? saved : undefined;
    const runId = resumed?.runId ?? randomUUID();
    const startedAt = resumed?.startedAt ?? new Date(clock.now()).toISOString();
    const log = openLog(runId);
    const checkpoint = new CheckpointFile(join(stateDir, "checkpoint.json"), runId);
    const children = new ChildProcesses(join(stateDir, "children"));
    const queue = new IssueQueue(saved?.queue);
    queue.add(issues);
    // With no issue in progress, a night's checkpoint belongs to a result that was already saved.
    if (ended || (newPlan && !queue.active())) checkpoint.clear();
    const interruptedAt = checkpoint.load();

    const plan = newPlan && (resumed?.night ?? newPlan(clock.now(), runId));
    const state = (): NightState => {
      const night = shift.plan ?? saved?.night;
      const { combined } = shift;
      return { version: 1, runId, startedAt, queue: queue.items(), ...(night ? { night } : {}), ...(combined ? { combined } : {}), ...(config.gate ? { repository: config.gate.repository } : {}) };
    };
    const save = () => stateFile.save(state());
    const agents = new TirionAgents(children, { ...options.agents, signal });
    const unproven: Unproven[] = [];
    // A moved base branch makes the saved tip worthless: night/combined then starts anew.
    const combinedTip = () => (shift.combined?.base === repo.baseTip() ? shift.combined.tip : repo.baseTip());
    const shift: Shift = { config, repo, agents, children, checkpoint, queue, log, save, signal, clock, plan, combined: saved?.combined, combinedTip, gate, unproven, state };

    if (log.has((entry) => entry.event === "run_started")) {
      const active = queue.active();
      const step = interruptedAt ? nextStep(interruptedAt) : plan && !active ? null : "pick";
      const issueKey = active?.issue.key ?? null;
      const agent = step === "fix" ? "fixer" : step === "inspect" ? "inspector" : null;
      log.write({
        ...{ event: "run_interrupted", issueKey, step, message: `Found at restart. Last log entry: ${log.lastTime()}` },
        // An agent may have been cut off, and its cost was never read.
        ...(agent ? { agent, costMinUsd: 0 } : {}),
        ...(active?.rework ? { rework: true } : {}),
      });
      const leftovers = await children.stopLeftovers(); // Before anything touches a worktree.
      unproven.push(...leftovers.unproven);
      setAsideUnproven(shift);
      const from =
        step && (!active || queue.active()) ? `Continuing from ${step}`
        : plan ? "Continuing the night"
        : "The last attempt was already recorded";
      const stopped = leftovers.stopped.length === 0 ? "" : `; stopped leftover ${leftovers.stopped.join(", ")}`;
      log.write({ event: "run_resumed", issueKey, step, message: `${from}${stopped}` });
      save();
    } else {
      unproven.push(...(await children.stopLeftovers()).unproven);
      save();
      const message = plan && `Planned until ${plan.plannedEnd}, cost limit $${plan.costLimitUsd}, SonarQube check every ${plan.checkMinutes} minutes`;
      log.write({ event: "run_started", ...(message ? { message } : {}) });
      setAsideUnproven(shift);
    }
    if (plan) {
      beat = createBeat(clock, log);
      stopBeats = clock.every(BEAT_MS, () => beat());
    }

    try {
      const result = await work(shift);
      log.write({ event: "run_finished", result: "ok" });
      return result;
    } finally {
      agents.dispose();
    }
  } finally {
    stopBeats();
    unlock();
  }
}

/** Hands every issue whose worktree may still be in use by an unproven process to a person. Safe to repeat. */
export function setAsideUnproven({ unproven, queue, log, checkpoint, save }: Shift): void {
  for (const { issueKey = queue.active()?.issue.key ?? null, message } of unproven) {
    if (!log.entries().some((entry) => entry.event === "leftover" && entry.message === message)) log.write({ event: "leftover", issueKey, message });
    const status = issueKey === null ? undefined : queue.get(issueKey)?.status;
    if (issueKey === null || (status !== "pending" && status !== "in_progress")) continue;
    if (status === "in_progress") checkpoint.clear(); // Before saving: a checkpoint must never outlive its issue's turn.
    queue.escalate(issueKey, message);
    save();
  }
}

/** Logs proof of life every few minutes, and every stretch of time in which this process did not run. */
function createBeat(clock: Clock, log: NightLog): () => void {
  let last = clock.now();
  let alive = last;
  return () => {
    const now = clock.now();
    const from = last;
    last = now; // First, because writing to the log beats again.
    if (now - from > BEAT_MS + LATE_MS) {
      alive = now;
      log.write({ event: "gap", from: new Date(from).toISOString(), message: "Nothing ran here: the Mac slept, or the process was suspended" });
    } else if (now - alive >= ALIVE_MS) {
      alive = now;
      log.write({ event: "alive" });
    }
  };
}
