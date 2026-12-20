import { GitHub, GitHubError, pullUrl, type PullRequest } from "./github.ts";
import type { Pull, QueueItem } from "./issue-queue.ts";
import { attemptOf, current, HeldError, logStep, OutageError, type Night } from "./night.ts";
import type { LogEvent } from "./night-log.ts";
import { CLOSED_MARKER, closingComment, findingsText, pullBody, pullMarker, pullTitle } from "./pull-request-text.ts";
import type { SonarGate } from "./sonar-gate.ts";
import type { TargetRepo } from "./target-repo.ts";

/** An analysis usually takes a few minutes. After this long it is trouble. */
const IN_TIME_MS = 20 * 60_000;

/** The target is not the repository that the config names, or must not be written to. */
export class RefusedError extends Error {
  override readonly name = "RefusedError";
}

export interface GateDecision {
  readonly outcome: "passed" | "rejected" | "needs_human";
  readonly reason: string;
}

/** Everything outside this machine that decides about a fix: GitHub and SonarQube Cloud. */
export class Gate {
  readonly github: GitHub;
  readonly sonar: SonarGate;
  readonly now: () => number;
  readonly #repo: TargetRepo;
  #verified = false;

  constructor(github: GitHub, sonar: SonarGate, repo: TargetRepo, now: () => number) {
    this.github = github;
    this.sonar = sonar;
    this.now = now;
    this.#repo = repo;
  }

  /** Throws a RefusedError unless the target may be written to, or an OutageError while that cannot be found out. */
  verify(): void {
    if (this.#verified) return;
    const problem = this.#repo.originProblem(this.github.repository) ?? this.github.problem();
    if (problem !== undefined) throw new RefusedError(`Refusing to start: ${problem}`);
    this.#repo.fetchMain();
    this.#verified = true;
  }
}

/** Whether the issue's pull request is under way, so that no agent is needed to go on with it. */
export function inGate(item: QueueItem | undefined): boolean {
  return item?.status === "in_progress" && item.pull !== undefined && item.pull.result === undefined;
}

/** A fix that was pushed but will not be merged: its pull request has to be closed. */
export function toClose({ status, pull }: QueueItem): boolean {
  return status === "needs_human" && pull?.number !== undefined && pull.result === "failed" && pull.closed === undefined;
}

/**
 * Takes a fix that passed the Inspector through its pull request: push, analysis, merge, and the analysis of
 * main. It throws a HeldError while SonarQube Cloud is not ready, and is called again later.
 *
 * Every stage first looks at what GitHub already has, then acts, then logs, then saves. A kill at any point
 * repeats at most one stage, which then finds its own work done.
 */
export async function passGate(night: Night, gate: Gate, key: string, commit: string, inspector: string): Promise<GateDecision> {
  const { queue, repo, save } = night;
  const { github, sonar } = gate;
  const { issue, pull: saved } = current(night, key);
  const time = () => new Date(gate.now()).toISOString();
  const update = (change: Partial<Pull>): Pull => {
    const pull = { ...(queue.get(key)?.pull as Pull), ...change };
    queue.setPull(key, pull);
    save();
    return pull;
  };
  const finish = (step: NonNullable<LogEvent["step"]>, result: NonNullable<Pull["result"]>, finding: string): GateDecision => {
    const words = { confirmed: "confirmed", failed: "rejected", still_open: "still_open", handed_over: "needs_human" } as const;
    logOnce(night, key, step, { result: words[result], message: finding });
    return decision(update({ result, finding }));
  };
  const wait = (what: string, since: string): never => {
    const minutes = Math.round((gate.now() - Date.parse(since)) / 60_000);
    if (minutes * 60_000 < IN_TIME_MS) throw new HeldError("analysis", what);
    const message = `${what}, for ${minutes} minutes now`;
    logStep(night, key, "gate", { result: "trouble", reason: "SonarQube analysis is late", message });
    throw new HeldError("late", message);
  };

  // The commits are saved before the push, so a restart knows which ones on GitHub are its own.
  let pull: Pull =
    saved?.commits.at(-1) === commit ? saved
    : update({
        ...{ commits: [...(saved?.commits ?? []), commit], inspector, stage: "pushing", since: time() },
        ...{ merge: undefined, gatePassed: undefined, seenOpen: undefined, result: undefined, finding: undefined },
      });
  if (pull.result) return decision(pull);
  const branch = `night/${key}`;
  const link = () => pullUrl(github.repository, pull.number!);

  if (pull.stage === "pushing") {
    const there = repo.remoteFix(key);
    if (there !== undefined && !pull.commits.includes(there)) {
      return finish("push", "handed_over", `Branch ${branch} on GitHub has commits that Night Shift did not make`);
    }
    if (there !== commit) repo.pushFix(key, commit, there);
    logOnce(night, key, "push", { result: "ok", message: `Pushed commit ${commit} to ${branch}` });

    const found = pull.number === undefined ? findPull(github.pulls(branch), commit) : github.pull(pull.number);
    if (found && !found.body.includes(pullMarker(key))) {
      return finish("pull_request", "handed_over", `Someone else opened ${pullUrl(github.repository, found.number)} from ${branch}`);
    }
    if (found && !found.open && found.merge === undefined) {
      return finish("pull_request", "handed_over", `Someone closed ${pullUrl(github.repository, found.number)}`);
    }
    const [title, body] = [pullTitle(issue), pullBody(issue, commit, inspector)];
    const { number } = found ?? github.openPull(branch, title, body);
    if (found?.open && found.body !== body) github.updatePull(number, title, body);
    const words = pull.commits.length > 1 ? "New commit in" : "Opened";
    logOnce(night, key, "pull_request", { result: "ok", message: `${words} ${pullUrl(github.repository, number)}` });
    pull = update({ number, stage: "analysis", since: time() });
  }

  if (pull.stage === "analysis") {
    const now = github.pull(pull.number!);
    if (now.merge !== undefined) pull = update({ stage: "merging" }); // By someone else. It is not undone, but it is checked.
    else {
      const changed = changedByOthers(now, pull);
      if (changed) return finish("gate", "handed_over", `${changed}: ${link()}`);
      const verdict = await sonar.pullRequest(now.number, commit);
      if (!verdict) return wait(`SonarQube Cloud has not analysed commit ${commit.slice(0, 7)} of ${link()} yet`, pull.since);
      if (!verdict.passed || verdict.newIssues.length > 0) return finish("gate", "failed", findingsText(verdict));
      logOnce(night, key, "gate", { result: "passed", message: `The quality gate passed commit ${commit}, with no new issue` });
      pull = update({ stage: "merging", gatePassed: true });
    }
  }

  if (pull.stage === "merging") {
    let now = github.pull(pull.number!);
    let merge = now.merge;
    if (merge === undefined) {
      const changed = changedByOthers(now, pull) ?? (now.head === commit ? undefined : "The pull request has another commit now");
      if (changed) return finish("merge", "handed_over", `Not merged. ${changed}: ${link()}`);
      if (now.mergeable === false) return finish("merge", "failed", "The fix conflicts with changes that came to main in the meantime. Redo it on the new main");
      try {
        merge = github.merge(now.number, commit, `Merge the fix for ${issue.rule} (#${now.number})`, `Night-Shift-Issue: ${key}`);
      } catch (error) {
        if (!(error instanceof GitHubError)) throw error;
        // A gh that outlived a kill may have merged it, or someone pushed at this very moment.
        now = github.pull(now.number);
        merge = now.merge;
        if (merge === undefined && now.head !== commit) return finish("merge", "handed_over", `Not merged. The pull request has another commit now: ${link()}`);
        if (merge === undefined && error.status === 409) throw new OutageError("GitHub problem", error.message);
        if (merge === undefined) throw error;
      }
    }
    const words = pull.gatePassed ? "Merged" : "Someone else merged, before the quality gate had passed,";
    logOnce(night, key, "merge", { result: "ok", message: `${words} ${link()} as ${merge}` });
    pull = update({ stage: "confirming", merge, since: time() });
  }

  repo.fetchMain(); // The next fix starts here.
  const merge = pull.merge!;
  const analysed = (await sonar.mainRevisions()).some((revision) => repo.isPartOf(merge, revision));
  if (!analysed) return wait(`SonarQube Cloud has not analysed main at ${merge.slice(0, 7)} yet`, pull.since);
  const { state, label } = await sonar.issue(key);
  if (state === "fixed") return finish("confirm", "confirmed", `SonarQube Cloud closed the issue on main as fixed, after ${link()}`);
  if (!pull.seenOpen) {
    // The list of issues can lag behind the analysis for a moment, so one look is not enough.
    update({ seenOpen: true });
    throw new HeldError("analysis", "The issue is not closed on main yet. Looking once more");
  }
  return state === "open"
    ? finish("confirm", "still_open", `Merged, but the issue is still open on main after SonarQube Cloud analysed it: ${link()}`)
    : finish("confirm", "handed_over", `Merged, but SonarQube Cloud shows the issue as "${label}" and not as fixed: ${link()}`);
}

/** Closes the pull request of a fix that failed for good. */
export function closeFailed(night: Night, gate: Gate, { issue, pull, lastRejectionReason = "No reason was saved" }: QueueItem): void {
  const { number } = pull!;
  const found = gate.github.pull(number!);
  if (found.open) gate.github.closePull(found.number, closingComment(lastRejectionReason), CLOSED_MARKER);
  logOnce(night, issue.key, "close", { result: "ok", message: `Closed ${pullUrl(gate.github.repository, found.number)} without merging` });
  night.queue.setPull(issue.key, { ...pull!, closed: "closed" });
  night.save();
}

function decision({ result, finding = "", inspector }: Pull): GateDecision {
  if (result === "confirmed") return { outcome: "passed", reason: inspector };
  return { outcome: result === "failed" ? "rejected" : "needs_human", reason: finding };
}

/** An open pull request, or one that already holds this very commit. */
function findPull(pulls: readonly PullRequest[], commit: string): PullRequest | undefined {
  return pulls.find(({ open }) => open) ?? pulls.find(({ head }) => head === commit);
}

/** An older commit of our own only means that GitHub has not noticed the push yet. */
function changedByOthers({ open, head }: PullRequest, { commits }: Pull): string | undefined {
  if (!open) return "Someone closed the pull request";
  return commits.includes(head) ? undefined : "Someone else pushed to the pull request";
}

/** A repeated stage must not say the same thing twice. */
function logOnce(night: Night, key: string, step: NonNullable<LogEvent["step"]>, entry: Partial<LogEvent>): void {
  const attempt = attemptOf(current(night, key));
  const said = night.log.has((other) => other.event === "step" && other.step === step && other.issueKey === key && other.attempt === attempt && other.result === entry.result);
  if (!said) logStep(night, key, step, entry);
}
