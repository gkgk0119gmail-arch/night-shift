import {
  AgentWorkflowRunner,
  defineWorkflow,
  OmegaRuntime,
  toolStep,
  type AgentWorkflowCheckpoint,
  type JsonObject,
  type ToolDefinition,
} from "@future-agi/omega-core";
import type { CheckpointFile } from "./checkpoint-file.ts";
import type { ChildProcesses } from "./child-processes.ts";
import type { IssueQueue, QueueItem } from "./issue-queue.ts";
import type { LogEvent, NightLog } from "./night-log.ts";
import { scopeProblem } from "./scope.ts";
import { issuePath } from "./sonar-issues.ts";
import { addedSuppressions } from "./suppression.ts";
import type { TargetConfig } from "./target-config.ts";
import { NeedsHumanError, type TargetRepo } from "./target-repo.ts";
import { coveredTask, fixerTask, inspectorTask, inWorktreeSandbox, parseVerdict, type AgentReply, type Cost, type TirionAgents } from "./tirion-agents.ts";

/** Work stopped for a reason that is not the issue's fault. The checkpoint stays, so the same step runs again later. */
export class HeldError extends Error {
  override readonly name = "HeldError";
  readonly kind: "trouble" | "stopped" | "cost_limit";

  constructor(kind: HeldError["kind"], message: string) {
    super(message);
    this.kind = kind;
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
}

/** What each step hands to the next. Once `outcome` is set, the steps before `record` do nothing. */
type Progress = {
  issueKey: string | null;
  commit: string | null;
  /** Set when a rework found nothing left to change: `commit` is then the tip of night/combined, not a fix. */
  covered?: boolean;
  outcome: "passed" | "rejected" | "needs_human" | null;
  reason: string | null;
};

const TEST_TIMEOUT_MS = 10 * 60_000;

const STEPS = { pick, fix, inspect, record };

/** The step a checkpoint continues with, or null when its attempt is already recorded. */
export function nextStep({ phase, scheduledNodeIds, completedNodeIds, nextNodeIds }: AgentWorkflowCheckpoint): keyof typeof STEPS | null {
  // A failed checkpoint names no next nodes; resuming it repeats the node that failed.
  const nodes = phase === "failed" ? scheduledNodeIds.filter((id) => !completedNodeIds.includes(id)) : nextNodeIds;
  return (Object.keys(STEPS) as (keyof typeof STEPS)[]).find((step) => nodes.includes(step)) ?? null;
}

/** Works on the next issue until it is done or needs a person. Returns undefined when none is left. */
export async function processNextIssue(night: Night): Promise<QueueItem | undefined> {
  let item: QueueItem | undefined;
  do item = await runAttempt(night);
  while (item?.status === "pending"); // A rejected issue keeps its place, so the next attempt picks it again.
  return item;
}

/**
 * Runs pick, fix, inspect and record once, one step per superstep, or finishes the attempt a checkpoint
 * was saved for. An unexpected failure throws and keeps the checkpoint, so the next call repeats only
 * the failed step and those after it.
 */
export async function runAttempt(night: Night): Promise<QueueItem | undefined> {
  let held: HeldError | undefined;
  const tools = Object.entries(STEPS).map(([name, step]): ToolDefinition => ({
    name,
    description: `Night Shift ${name} step`,
    inputSchema: { type: "object" },
    // A step's input is the previous step's tool result, with its return value under `content`.
    execute: async (input: JsonObject) => {
      try {
        return await step(night, input["content"] as Progress);
      } catch (error) {
        if (error instanceof HeldError) held = error; // Omega passes on only the text of an error.
        throw error;
      }
    },
  }));
  const { workflow } = defineWorkflow({ name: "night-shift-issue", steps: tools.map((tool) => toolStep(tool.name, tool)) });
  const runtime = new OmegaRuntime();
  for (const tool of tools) runtime.tools.register(tool);

  // Every step is safe to repeat, so Omega's tool journal, which would refuse to repeat one, stays off.
  const runner = new AgentWorkflowRunner({
    runtime,
    journal: false,
    onEvent: ({ kind, checkpoint }) => {
      if (kind === "workflow.checkpointed" && checkpoint) night.checkpoint.save(checkpoint);
    },
  });
  const checkpoint = night.checkpoint.load();
  const input = { input: {} };
  const run = checkpoint ? await runner.resume(workflow, input, { checkpoint }) : await runner.run(workflow, input);
  if (run.status !== "succeeded") {
    if (held) throw held;
    const failed = run.steps.findLast((step) => step.status === "failed");
    throw new Error(`Workflow ${run.status} at ${failed?.nodeId ?? "unknown step"}: ${failed?.error ?? "no details"}`);
  }
  // The result is saved by now. After a kill before this line, resuming changes nothing.
  night.checkpoint.clear();
  // The last one: a resumed run also lists the failed try it repeated. Steps from a checkpoint keep only `output`.
  const output = run.steps.findLast((step) => step.nodeId === "record")?.output as JsonObject | undefined;
  const recorded = output?.["content"] as Progress | undefined;
  return recorded?.issueKey ? night.queue.get(recorded.issueKey) : undefined;
}

function pick(night: Night): Progress {
  const item = night.queue.pick();
  if (!item) return { issueKey: null, commit: null, outcome: null, reason: null };
  night.save();
  const path = issuePath(item.issue);
  const problem = scopeProblem(night.config, path, (file) => [night.repo.read(file)]);
  const message = problem ?? (item.rework && `Rework on top of night/combined. Why: ${item.rework.reason}`);
  logStep(night, item.issue.key, "pick", { result: problem ? "needs_human" : "ok", ...(message ? { message } : {}) });
  return { issueKey: item.issue.key, commit: null, outcome: problem ? "needs_human" : null, reason: problem ?? null };
}

async function fix(night: Night, progress: Progress): Promise<Progress> {
  if (!progress.issueKey || progress.outcome) return progress;
  const { repo } = night;
  const item = current(night, progress.issueKey);
  const { issue, rework, lastRejectionReason } = item;
  const attempt = attemptOf(item);
  const fail = (reason: string, cost: Cost): Progress => {
    logStep(night, issue.key, "fix", { agent: "fixer", result: "error", ...cost, message: reason });
    return { ...progress, outcome: "rejected", reason };
  };

  try {
    const { worktree, base, commit: existing } =
      rework ? repo.prepareRework(issue.key, night.combinedTip?.() ?? repo.baseTip()) : repo.prepareFix(issue.key, attempt);
    if (existing) {
      logStep(night, issue.key, "fix", { result: "ok", message: `Reused fix commit ${existing}` });
      return { ...progress, commit: existing };
    }
    const main = repo.mainTip();
    const firstFix = rework && repo.fixCommit(issue.key);
    const context = rework ? { leftOut: rework.reason, diff: firstFix ? repo.diff(repo.parent(firstFix), firstFix) : "" } : lastRejectionReason;
    const reply = await askAgent(night, issue.key, "fix", worktree, fixerTask(issue, issuePath(issue), context));
    if (reply.error !== undefined) return fail(reply.error, reply.cost);
    if (repo.mainTip() !== main) return fail("The target's main branch moved while the Fixer ran", reply.cost);
    if (repo.head(worktree) !== base) return fail("The Fixer changed the branch history", reply.cost);
    const commit = repo.commitFix(worktree, issue, attempt, rework !== undefined);
    if (!commit && rework) {
      // Often right: a neighbouring fix can resolve this issue too. The Inspector decides.
      logStep(night, issue.key, "fix", { agent: "fixer", result: "ok", ...reply.cost, message: "The Fixer found nothing left to change on top of night/combined" });
      return { ...progress, commit: base, covered: true };
    }
    if (!commit) return fail("The Fixer changed nothing", reply.cost);
    logStep(night, issue.key, "fix", { agent: "fixer", result: "ok", ...reply.cost, message: `Created fix commit ${commit}` });
    return { ...progress, commit };
  } catch (error) {
    if (!(error instanceof NeedsHumanError)) throw error;
    logStep(night, issue.key, "fix", { result: "needs_human", message: error.message });
    return { ...progress, outcome: "needs_human", reason: error.message };
  }
}

async function inspect(night: Night, progress: Progress): Promise<Progress> {
  const { issueKey, commit, outcome, covered = false } = progress;
  if (!issueKey || !commit || outcome) return progress;
  const { repo } = night;
  const { issue, rework } = current(night, issueKey);
  const base = covered ? commit : repo.parent(commit);
  const finish = (verdict: "passed" | "rejected", reason: string, entry: Partial<LogEvent> = {}): Progress => {
    logStep(night, issueKey, "inspect", { result: verdict, message: reason, ...entry });
    return { ...progress, outcome: verdict, reason };
  };

  const changed = repo.changedFiles(base, commit);
  const versions = (path: string) => [repo.read(path, base), repo.read(path, commit)];
  const problems = changed.flatMap((path) => scopeProblem(night.config, path, versions) ?? []);
  if (problems.length > 0) return finish("rejected", `The fix touched files it may not change: ${problems.join("; ")}`);
  const suppressions = changed.flatMap((path) => addedSuppressions(repo.read(path, base) ?? "", repo.read(path, commit) ?? ""));
  if (suppressions.length > 0) return finish("rejected", `The fix suppresses a check instead of fixing the code: ${suppressions.join("; ")}`);

  const worktree = repo.openWorktree(issueKey, rework !== undefined);
  repo.reset(worktree, commit);
  const failure = await runTests(night, issueKey, worktree);
  if (failure !== undefined) return finish("rejected", failure);
  repo.reset(worktree, commit); // Remove files the tests left, so the Inspector sees exactly the fix.

  const task = covered ? coveredTask(issue, issuePath(issue)) : inspectorTask(issue, issuePath(issue), repo.diff(base, commit));
  const reply = await askAgent(night, issueKey, "inspect", worktree, task);
  const entry = { agent: "inspector", ...reply.cost } as const;
  if (reply.text === undefined) return finish("rejected", reply.error ?? "The Inspector failed", { ...entry, result: "error" });
  if (repo.head(worktree) !== commit || !repo.isClean(worktree)) {
    return finish("rejected", "The Inspector changed files, so its verdict does not count", { ...entry, result: "error" });
  }
  const verdict = parseVerdict(reply.text);
  if (!verdict) return finish("rejected", "The Inspector gave no valid verdict", { ...entry, result: "error" });
  return finish(verdict.verdict, verdict.reason, entry);
}

function record(night: Night, progress: Progress): Progress {
  const { issueKey, outcome } = progress;
  if (!issueKey) return progress;
  // This step logs, then saves. When a kill makes it repeat, neither may happen twice.
  const before = current(night, issueKey);
  if (before.status !== "in_progress") return progress;
  const attempt = attemptOf(before);
  const reason = progress.reason ?? "No reason given";
  const item =
    outcome === "passed" ? night.queue.pass(issueKey, progress.covered)
    : outcome === "needs_human" ? night.queue.escalate(issueKey, reason)
    : night.queue.reject(issueKey, reason);
  // A failed rework leaves the issue done, because its first fix is still good. Combining it is up to a person.
  const result = item.rework?.result === "failed" ? "needs_human" : item.status === "done" ? "passed" : item.status === "needs_human" ? "needs_human" : "rejected";
  const logged = night.log.has((entry) => entry.event === "step" && entry.step === "record" && entry.issueKey === issueKey && entry.attempt === attempt);
  if (!logged) logStep(night, issueKey, "record", { result, attempt, message: reason });
  night.save();
  return progress;
}

/** Runs the step's agent. An outage or a stop is logged and thrown, so it never counts against the issue. */
async function askAgent(night: Night, issueKey: string, step: "fix" | "inspect", worktree: string, task: string): Promise<AgentReply> {
  night.beforeAgent?.();
  const agent = step === "fix" ? "fixer" : "inspector";
  const reply = await night.agents.run(agent, issueKey, worktree, task);
  if (reply.error === undefined) return reply;
  const entry = { agent, ...reply.cost, message: reply.error } as const;
  if (night.signal?.aborted) {
    logStep(night, issueKey, step, { ...entry, result: "stopped" });
    throw new HeldError("stopped", reply.error);
  }
  if (reply.outage !== undefined) {
    logStep(night, issueKey, step, { ...entry, result: "trouble", reason: reply.outage });
    throw new HeldError("trouble", `${reply.outage}: ${reply.error}`);
  }
  return reply;
}

/** Returns why the tests did not pass, or undefined when they did. `issueKey` is null for the combined branch. */
export async function runTests({ config, children, signal }: Night, issueKey: string | null, worktree: string): Promise<string | undefined> {
  const { exitCode, timedOut, stdout, stderr } = await children.track({ name: "test run", issueKey }, config.testCommand, (launch) =>
    inWorktreeSandbox(worktree, (sandbox) => sandbox.run({ ...launch, timeoutMs: TEST_TIMEOUT_MS, ...(signal ? { signal } : {}) })),
  );
  if (signal?.aborted && exitCode !== 0) throw new HeldError("stopped", "Stopped during a test run");
  if (exitCode === 0 && !timedOut) return undefined;
  const output = `${stdout}\n${stderr}`.trim().slice(-2000);
  return `Tests ${timedOut ? "timed out" : `failed with exit code ${exitCode}`}:\n${output}`;
}

function current(night: Night, key: string): QueueItem {
  const item = night.queue.get(key);
  if (!item) throw new Error(`Issue ${key} is not in the queue`);
  return item;
}

/** Which attempt an issue is on, from 1. A rework comes after the attempt that passed. */
function attemptOf({ rejections, rework }: QueueItem): number {
  return rejections + (rework ? 2 : 1);
}

function logStep(night: Night, issueKey: string, step: NonNullable<LogEvent["step"]>, entry: Partial<LogEvent>): void {
  const item = current(night, issueKey);
  night.log.write({ attempt: attemptOf(item), ...(item.rework ? { rework: true } : {}), ...entry, event: "step", issueKey, step });
}
