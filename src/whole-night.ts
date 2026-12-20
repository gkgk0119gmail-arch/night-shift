import { HeldError, runAttempt, runTests } from "./issue-workflow.ts";
import type { Issue } from "./issue-queue.ts";
import { spending } from "./night-figures.ts";
import type { LogEvent } from "./night-log.ts";
import { writeReport } from "./report.ts";
import { setAsideUnproven, withShift, type NightOptions, type Shift } from "./run-night.ts";
import { scopeProblem } from "./scope.ts";
import { fetchOpenIssues, sortIssues } from "./sonar-issues.ts";
import { CLASH, clashes, CONFLICT, type Combined, type CombinedFix, type NightPlan } from "./state-file.ts";
import { fixBranch, NeedsHumanError } from "./target-repo.ts";

export interface WholeNightOptions extends Omit<NightOptions, "issues"> {
  readonly reportsDir: string;
  /** The shortest time the night lasts. */
  readonly hours: number;
  readonly checkMinutes: number;
  readonly costLimitUsd: number;
  readonly fetchIssues?: (project: string) => Promise<Issue[]>;
}

const MINUTE_MS = 60_000;
const MAX_PAUSE_MINUTES = 30;
/** Unexpected failures of one issue before it goes to a person. */
const MAX_FAILURES = 3;

type PlannedShift = Shift & { plan: NightPlan };

/** Works through the queue, then watches for new issues until the planned end. Returns the report's path. */
export function runWholeNight(options: WholeNightOptions): Promise<string> {
  const { hours, checkMinutes, costLimitUsd, reportsDir, fetchIssues = fetchOpenIssues } = options;
  const newPlan = (start: number, runId: string): NightPlan => ({
    ...{ runId, checkMinutes, costLimitUsd, outOfScope: [] },
    plannedEnd: new Date(start + hours * 60 * MINUTE_MS).toISOString(),
    nextCheck: new Date(start).toISOString(),
  });
  return withShift({ ...options, issues: [] }, newPlan, async (shift) => {
    // After a kill while writing the report, only the report is left to do.
    if (!shift.log.has((entry) => entry.event === "night_ended")) {
      await work(shift as PlannedShift, fetchIssues);
      const stopped = options.signal?.aborted === true;
      shift.log.write({ event: "night_ended", result: stopped ? "stopped" : "ok", message: stopped ? "Stopped by a person before the planned end" : "Reached the planned end" });
    }
    return writeReport(reportsDir, shift.log.path, shift.state(), shift.config.folder);
  });
}

async function work(shift: PlannedShift, fetchIssues: (project: string) => Promise<Issue[]>): Promise<void> {
  const { queue, log, clock, signal } = shift;
  const { costLimitUsd } = shift.plan;
  const end = Date.parse(shift.plan.plannedEnd);
  const overLimit = () => spending(log.entries()).countedUsd >= costLimitUsd;
  const working: PlannedShift = Object.assign(shift, {
    beforeAgent: () => {
      if (signal?.aborted) throw new HeldError("stopped", "Stopped before an agent started");
      if (overLimit()) throw new HeldError("cost_limit", "The cost limit is reached");
    },
  });
  let pauses = 0;
  let retryAt = 0;
  let trouble = "";
  let failedChecks = 0;

  while (!signal?.aborted) {
    if (await combineNext(working)) continue;
    requestReworks(working);
    const now = clock.now();
    if (now < end && now >= Date.parse(shift.plan.nextCheck)) {
      failedChecks = (await check(working, fetchIssues, failedChecks)) ? 0 : failedChecks + 1;
      continue;
    }

    const hasWork = queue.items().some(({ status }) => status === "pending" || status === "in_progress");
    const limited = overLimit();
    if (limited && !log.has((entry) => entry.event === "cost_limit")) {
      log.write({ event: "cost_limit", message: `Counted $${spending(log.entries()).countedUsd.toFixed(2)} of $${costLimitUsd}. No more agents tonight` });
    }
    if (hasWork && !limited && now >= retryAt) {
      const problem = await attempt(working);
      pauses = problem === undefined ? 0 : pauses + 1;
      trouble = problem ?? "";
      if (problem !== undefined) retryAt = clock.now() + pauseMs(pauses);
      continue;
    }

    if (now >= end) return;
    const troubled = hasWork && !limited;
    const until = Math.min(end, Date.parse(shift.plan.nextCheck), troubled ? retryAt : Infinity);
    const [reason, why] =
      troubled ? ["trouble", `Waiting before the next try: ${trouble}`]
      : hasWork ? ["cost limit", "The cost limit is reached, so the remaining issues have to wait"]
      : ["watch", "No issues left. Watching for new ones"];
    log.write({ event: "wait_started", reason, message: `${why}. Until ${new Date(until).toISOString()}` });
    await clock.sleepUntil(until, signal);
    log.write({ event: "wait_ended", reason });
  }
}

/** Tries the next issue once. Returns what kept it from being tried properly, or undefined. */
async function attempt(shift: PlannedShift): Promise<string | undefined> {
  const { queue, log, checkpoint, signal, save } = shift;
  const handOverAfterFailures = (message: string): boolean => {
    const key = queue.active()?.issue.key;
    if (key === undefined || failures(shift, key, null) < MAX_FAILURES) return false;
    checkpoint.clear(); // Before saving: a checkpoint must never outlive its issue's turn.
    queue.escalate(key, message);
    save();
    return true;
  };
  // A kill can come between the last failure and the handover.
  if (handOverAfterFailures(`Failed unexpectedly ${MAX_FAILURES} times. See the log`)) return undefined;
  try {
    await runAttempt(shift);
    save();
    return undefined;
  } catch (error) {
    if (await stopping(signal)) return undefined;
    if (error instanceof HeldError) return error.kind === "trouble" ? error.message : undefined;
    const message = describeError(error);
    const active = queue.active();
    log.write({ event: "failure", issueKey: active?.issue.key ?? null, result: "error", message, ...(active?.rework ? { rework: true } : {}) });
    handOverAfterFailures(`Failed unexpectedly ${MAX_FAILURES} times. Last: ${message}`);
    return active ? undefined : message; // With no issue to blame, pause instead.
  }
}

/** Reads SonarQube and queues issues never seen before. Returns false when it could not be read. */
async function check(shift: PlannedShift, fetchIssues: (project: string) => Promise<Issue[]>, failedBefore: number): Promise<boolean> {
  const { config, repo, queue, log, clock, save } = shift;
  let entry: Partial<LogEvent>;
  let nextMs = shift.plan.checkMinutes * MINUTE_MS;
  let outOfScope = shift.plan.outOfScope;
  try {
    const issues = await fetchIssues(config.sonarProject);
    const sorted = sortIssues(issues, (path) => scopeProblem(config, path, (file) => [repo.read(file)]));
    const added = queue.add(sorted.inScope);
    outOfScope = sorted.outOfScope.map(({ issue, reason }) => ({ key: issue.key, reason }));
    const news = added === 0 ? "Nothing new" : `${added} new in scope`;
    entry = { result: "ok", added, message: `${news}. ${issues.length} open issues, ${outOfScope.length} out of scope` };
  } catch (error) {
    nextMs = Math.min(nextMs, pauseMs(failedBefore + 1));
    entry = { result: "trouble", reason: "SonarQube problem", message: describeError(error) };
  }
  shift.plan = { ...shift.plan, outOfScope, nextCheck: new Date(clock.now() + nextMs).toISOString() };
  save();
  log.write({ event: "check", ...entry });
  setAsideUnproven(shift);
  return entry.result === "ok";
}

/**
 * Queues one rework for every passed fix that clashes with night/combined, also for those an earlier night
 * left out. It follows from the saved state alone, so after a kill it simply happens again.
 */
function requestReworks({ queue, combined, save }: PlannedShift): void {
  const due = (combined?.fixes ?? []).filter(({ key, leftOut }) => {
    const item = queue.get(key);
    return item?.status === "done" && !item.rework && leftOut !== undefined && clashes(leftOut);
  });
  for (const { key, leftOut = "" } of due) queue.requestRework(key, leftOut);
  if (due.length > 0) save();
}

/** The next passed fix that night/combined does not know yet: first fixes before reworks, as they came. */
function nextToCombine(queue: Shift["queue"], combined: Combined): CombinedFix | undefined {
  const waiting = queue.items().flatMap(({ issue: { key }, status, rework }): CombinedFix[] => {
    if (status !== "done") return [];
    const known = combined.fixes.find((fix) => fix.key === key);
    // What passed last counts: the rework when there is a good one, otherwise the first fix.
    if (rework?.result === "passed" || rework?.result === "covered") return known?.rework ? [] : [{ key, rework: true }];
    return known ? [] : [{ key }];
  });
  return waiting.find((fix) => !fix.rework) ?? waiting[0];
}

/**
 * Adds the next passed fix to night/combined and runs the tests, or leaves it out. The branch grows from
 * the last good commit, so no set of fixes is tested twice. Returns false when there is nothing to add.
 */
async function combineNext(shift: PlannedShift): Promise<boolean> {
  const { repo, queue, log, unproven, signal, save } = shift;
  if (unproven.some(({ issueKey }) => issueKey === null)) return false;
  const base = repo.baseTip();
  if (shift.combined && shift.combined.base !== base) queue.forgetReworks();
  const combined = shift.combined?.base === base ? shift.combined : { base, tip: base, fixes: [] };
  const next = nextToCombine(queue, combined);
  if (next === undefined) return false;
  const { key } = next;
  const rework = next.rework === true;
  const covered = queue.get(key)?.rework?.result === "covered";

  let tip = combined.tip;
  let leftOut: string | undefined;
  try {
    const commit = covered ? undefined : repo.fixCommit(key, rework);
    if (commit === undefined && !covered) throw new NeedsHumanError(`Branch night/${fixBranch(key, rework)} no longer has its fix`);
    const worktree = repo.openCombined(tip);
    const pick = commit === undefined ? "empty" : repo.cherryPick(worktree, commit);
    if (pick === "conflict") leftOut = CONFLICT;
    if (pick === "picked") {
      const failure = await runTests(shift, null, worktree);
      if (failure === undefined) tip = repo.head(worktree);
      else leftOut = `${CLASH} ${failure}`;
    }
    repo.reset(worktree, tip);
  } catch (error) {
    if (await stopping(signal)) return false;
    if (!(error instanceof NeedsHumanError)) {
      log.write({ event: "failure", issueKey: key, step: "combine", result: "error", message: describeError(error), ...(rework ? { rework } : {}) });
      if (failures(shift, key, "combine") < MAX_FAILURES) return true;
    }
    leftOut = describeError(error);
  }
  // Logged, then saved: when a kill makes this repeat, the log must not say it twice.
  const fix: CombinedFix = { key, ...(leftOut === undefined ? {} : { leftOut }), ...(rework ? { rework } : {}) };
  if (!log.has((entry) => entry.event === "step" && entry.step === "combine" && entry.issueKey === key && (entry.rework === true) === rework)) {
    const message = leftOut ?? (covered ? "Nothing to add: night/combined already resolves this issue" : undefined);
    log.write({ event: "step", step: "combine", issueKey: key, result: leftOut === undefined ? "ok" : "left_out", ...(message ? { message } : {}), ...(rework ? { rework } : {}) });
  }
  shift.combined = { base, tip, fixes: [...combined.fixes.filter((known) => known.key !== key), fix] };
  save();
  return true;
}

/** Counted separately for a rework, so it does not inherit the failures of the first fix. */
function failures({ log, queue }: Shift, key: string, step: "combine" | null): number {
  const rework = queue.get(key)?.rework !== undefined;
  return log.entries().filter((entry) => entry.event === "failure" && entry.issueKey === key && entry.step === step && (entry.rework === true) === rework).length;
}

/** 1, 2, 4, 8, 16, then 30 minutes. */
function pauseMs(pauses: number): number {
  return Math.min(MAX_PAUSE_MINUTES, 2 ** (pauses - 1)) * MINUTE_MS;
}

/** Ctrl-C also hits a git command in progress. That error arrives before the signal does, so let it catch up. */
async function stopping(signal: AbortSignal | undefined): Promise<boolean> {
  await new Promise((resolve) => setImmediate(resolve));
  return signal?.aborted === true;
}

function describeError(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 2000);
}
