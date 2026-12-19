import { execFileSync } from "node:child_process";
import { existsSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Issue } from "./issue-queue.ts";

/** The issue cannot be handled safely without a person. */
export class NeedsHumanError extends Error {
  override readonly name = "NeedsHumanError";
}

export interface PreparedFix {
  readonly worktree: string;
  /** The commit the fix starts from. */
  readonly base: string;
  /** The fix commit when this attempt already made one. */
  readonly commit: string | undefined;
}

const MAIN = "refs/heads/main";

/** The branch that collects every passed fix, beside the issue branches. */
const COMBINED = "combined";

const EMAIL = "night-shift@localhost";
const IDENTITY = ["-c", "user.name=Night Shift Fixer", "-c", `user.email=${EMAIL}`];

/** How long a git command that outlived a killed Night Shift may take to finish. */
const GIT_FINISH_MS = 5_000;

/**
 * Git access to the target repository. Every commit happens on `night/<issue key>` or `night/combined`
 * in a worktree beside the main checkout. The base branch is created when missing and never moved after that.
 * Nothing here checks out, commits to or pushes any other branch.
 */
export class TargetRepo {
  readonly #root: string;
  readonly #base: string;

  constructor(path: string, baseBranch: string) {
    this.#root = realpathSync(path);
    // Without this check, git would fall back to a repository in a parent folder, such as Night Shift's own.
    const top = git(this.#root, "rev-parse", "--show-toplevel").trim();
    if (realpathSync(top) !== this.#root) throw new Error(`${path} is not the root of a git repository`);
    git(this.#root, "rev-parse", "--verify", MAIN);
    this.#base = `refs/heads/${baseBranch}`;
    if (git(this.#root, "for-each-ref", this.#base) === "") git(this.#root, "branch", "--no-track", baseBranch, MAIN);
  }

  mainTip(): string {
    return this.#commit(this.#root, MAIN);
  }

  baseTip(): string {
    return this.#commit(this.#root, this.#base);
  }

  /** The file's content in a commit (the base branch by default), or undefined when it does not exist there. */
  read(path: string, commit: string = this.#base): string | undefined {
    if (git(this.#root, "ls-tree", "--name-only", "-z", commit, "--", path) === "") return undefined;
    return git(this.#root, "show", `${commit}:${path}`);
  }

  /**
   * Readies the issue's branch and worktree for an attempt. A fix commit from this attempt is kept;
   * one from an earlier, rejected attempt is taken off the branch, so a branch never holds two.
   * A new attempt starts from the base branch as it is now.
   */
  prepareFix(key: string, attempt: number): PreparedFix {
    const worktree = this.openWorktree(key);
    const tip = this.head(worktree);
    const fix = this.#findFix(key);
    if (!fix) {
      if (git(this.#root, "rev-list", "--count", `${this.#base}..${branchRef(key)}`).trim() !== "0") {
        throw new NeedsHumanError(`Branch night/${key} has commits that Night Shift did not make`);
      }
    } else {
      if (fix.commit !== tip) throw new NeedsHumanError(`Branch night/${key} has commits on top of the fix`);
      if (fix.attempt >= attempt) {
        this.reset(worktree, tip);
        return { worktree, base: this.parent(tip), commit: tip };
      }
    }
    const base = this.baseTip();
    this.reset(worktree, base);
    return { worktree, base, commit: undefined };
  }

  /** Opens the issue's worktree, creating it and its branch when missing. */
  openWorktree(key: string): string {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(key) || key === COMBINED) throw new NeedsHumanError(`Issue key is not usable as a branch name: ${key}`);
    return this.#open(key);
  }

  /** The fix commit on an issue's branch, or undefined when the branch or the commit is gone. */
  fixCommit(key: string): string | undefined {
    return git(this.#root, "for-each-ref", branchRef(key)) === "" ? undefined : this.#findFix(key)?.commit;
  }

  /** Opens the worktree of `night/combined` with the branch at `tip`. Refuses to drop anyone else's commits. */
  openCombined(tip: string): string {
    const worktree = this.#open(COMBINED);
    const committers = git(worktree, "log", "--format=%ce", `${tip}..HEAD`).split("\n").filter(Boolean);
    if (committers.some((email) => email !== EMAIL)) throw new NeedsHumanError("Branch night/combined has commits that Night Shift did not make");
    this.reset(worktree, tip);
    return worktree;
  }

  /** Adds a commit on top of the worktree's branch. `empty` means the branch already has the change. */
  cherryPick(worktree: string, commit: string): "picked" | "empty" | "conflict" {
    try {
      git(worktree, ...IDENTITY, "cherry-pick", commit);
      return "picked";
    } catch (error) {
      if (git(worktree, "ls-files", "--unmerged") !== "") return "conflict";
      if (existsSync(resolve(worktree, git(worktree, "rev-parse", "--git-path", "CHERRY_PICK_HEAD").trim())) && this.isClean(worktree)) return "empty";
      throw error;
    }
  }

  #open(key: string): string {
    const worktree = join(`${this.#root}-worktrees`, key);
    if (!existsSync(worktree)) {
      git(this.#root, "worktree", "prune");
      const exists = git(this.#root, "for-each-ref", branchRef(key)) !== "";
      if (exists) git(this.#root, "worktree", "add", "--quiet", worktree, `night/${key}`);
      else git(this.#root, "worktree", "add", "--quiet", "--no-track", "-b", `night/${key}`, worktree, this.#base);
    }
    this.#assertOnBranch(worktree, key);
    this.#waitForIndex(worktree);
    return worktree;
  }

  /**
   * A git command started by a killed Night Shift finishes on its own within moments. A lock that stays
   * longer was left by a git that died too, and only Night Shift uses this worktree, so it is removed.
   */
  #waitForIndex(worktree: string): void {
    const lock = resolve(worktree, git(worktree, "rev-parse", "--git-path", "index.lock").trim());
    const deadline = Date.now() + GIT_FINISH_MS;
    while (existsSync(lock) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    if (existsSync(lock)) rmSync(lock, { force: true });
  }

  /** Commits everything in the worktree as the issue's fix. Returns undefined when nothing changed. */
  commitFix(worktree: string, issue: Issue, attempt: number): string | undefined {
    this.#assertOnBranch(worktree, issue.key);
    if (this.isClean(worktree)) return undefined;
    git(worktree, "add", "--all");
    git(
      worktree,
      ...IDENTITY,
      ...["commit", "--quiet", "-m", `Fix ${issue.rule}`],
      ...["-m", `Night-Shift-Issue: ${issue.key}\nNight-Shift-Attempt: ${attempt}`],
    );
    return this.head(worktree);
  }

  /** Makes the worktree match a commit exactly, apart from ignored files. */
  reset(worktree: string, commit: string): void {
    git(worktree, "reset", "--quiet", "--hard", commit);
    git(worktree, "clean", "--quiet", "-fd");
  }

  head(worktree: string): string {
    return this.#commit(worktree, "HEAD");
  }

  parent(commit: string): string {
    return this.#commit(this.#root, `${commit}^`);
  }

  isClean(worktree: string): boolean {
    return git(worktree, "status", "--porcelain") === "";
  }

  changedFiles(base: string, commit: string): string[] {
    return git(this.#root, "diff", "--name-only", "--no-renames", "-z", base, commit).split("\0").filter(Boolean);
  }

  diff(base: string, commit: string): string {
    return git(this.#root, "diff", "--no-ext-diff", "--no-renames", base, commit);
  }

  #commit(cwd: string, ref: string): string {
    return git(cwd, "rev-parse", "--verify", `${ref}^{commit}`).trim();
  }

  #assertOnBranch(worktree: string, key: string): void {
    const top = realpathSync(git(worktree, "rev-parse", "--show-toplevel").trim());
    const branch = git(worktree, "rev-parse", "--symbolic-full-name", "HEAD").trim();
    if (top !== worktree || branch !== branchRef(key)) {
      throw new NeedsHumanError(`${worktree} is not a worktree on branch night/${key}`);
    }
  }

  #findFix(key: string): { commit: string; attempt: number } | undefined {
    const trailer = (name: string) => `%(trailers:key=${name},valueonly,separator=%x2C)`;
    const log = git(
      this.#root,
      ...["log", `--format=%H|${trailer("Night-Shift-Issue")}|${trailer("Night-Shift-Attempt")}`],
      ...["--fixed-strings", `--grep=Night-Shift-Issue: ${key}`, branchRef(key)],
    );
    for (const line of log.split("\n")) {
      const [commit, issueKey, attempt] = line.split("|");
      if (commit && issueKey === key) return { commit, attempt: Number(attempt) };
    }
    return undefined;
  }
}

function branchRef(key: string): string {
  return `refs/heads/night/${key}`;
}

function git(cwd: string, ...args: string[]): string {
  // Hooks and signing from the target or the user's settings must not run or prompt overnight.
  const settings = ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", "-c", "core.quotePath=false"];
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  return execFileSync("git", [...settings, ...args], {
    cwd,
    env: { ...env, GIT_TERMINAL_PROMPT: "0" },
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}
