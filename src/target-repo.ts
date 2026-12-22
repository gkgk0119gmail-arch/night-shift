import { execFileSync } from "node:child_process";
import { existsSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Issue } from "./issue-queue.ts";
import { OutageError } from "./night.ts";
import { programPath } from "./programs.ts";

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
/** With a gate, fixes start from main as it is on GitHub. The local main is never moved. */
const REMOTE_MAIN = "refs/remotes/origin/main";
const REMOTE_TIMEOUT_MS = 120_000;

/** The branch that collects every passed fix, beside the issue branches. */
const COMBINED = "combined";

/**
 * The branch name under `night/` for an issue's fix or its rework. The rework has its own branch, so the
 * first fix stays intact. An issue key cannot contain a dot, so the two never mix.
 */
export function fixBranch(key: string, rework: boolean): string {
  return rework ? `${key}.rework` : key;
}

const EMAIL = "night-shift@localhost";
const IDENTITY = ["-c", "user.name=Night Shift Fixer", "-c", `user.email=${EMAIL}`];

/** How long a git command that outlived a killed Night Shift may take to finish. */
const GIT_FINISH_MS = 5_000;

/**
 * Git access to the target repository. Every commit happens on `night/<issue key>`, `night/<issue key>.rework`
 * or `night/combined` in a worktree beside the main checkout. The base branch is created when missing and never moved after that.
 * Nothing here checks out or commits to any other branch. Only `pushFix` pushes, and only a `night/<issue key>` branch.
 */
export class TargetRepo {
  readonly #root: string;
  readonly #base: string;

  /** `gated` makes main on GitHub the base, instead of a local branch. */
  constructor(path: string, baseBranch: string, gated = false) {
    this.#root = realpathSync(path);
    // Without this check, git would fall back to a repository in a parent folder, such as Night Shift's own.
    const top = git(this.#root, "rev-parse", "--show-toplevel").trim();
    if (realpathSync(top) !== this.#root) throw new Error(`${path} is not the root of a git repository`);
    git(this.#root, "rev-parse", "--verify", MAIN);
    this.#base = gated ? REMOTE_MAIN : `refs/heads/${baseBranch}`;
    if (!gated && git(this.#root, "for-each-ref", this.#base) === "") git(this.#root, "branch", "--no-track", baseBranch, MAIN);
  }

  /** Why origin is not exactly this GitHub repository, or undefined when it is. It looks at the push address too. */
  originProblem(repository: string): string | undefined {
    const urls = ["remote.origin.url", "remote.origin.pushurl"].flatMap((name) => {
      // git exits with 1 when a setting is missing, so this asks for all of them and picks.
      const prefix = `${name}\n`;
      return git(this.#root, "config", "--null", "--list").split("\0").filter((entry) => entry.startsWith(prefix)).map((entry) => entry.slice(prefix.length));
    });
    if (urls.length === 0) return "the clone has no remote named origin";
    const other = urls.find((url) => /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(url)?.[1]?.toLowerCase() !== repository.toLowerCase());
    // Not quoted: an address can hold a password.
    return other === undefined ? undefined : `the clone's origin is not ${repository} on GitHub`;
  }

  /** Reads main from GitHub. */
  fetchMain(): void {
    this.#remote("fetch", "--quiet", "--no-tags", "origin", `+${MAIN}:${REMOTE_MAIN}`);
  }

  /** Main on GitHub right now, without saving anything. */
  remoteMain(): string | undefined {
    return this.#remote("ls-remote", "origin", MAIN).split("\t")[0] || undefined;
  }

  /** The commit at the end of the issue's branch on GitHub, or undefined when there is no such branch. */
  remoteFix(key: string): string | undefined {
    return this.#remote("ls-remote", "origin", branchRef(key)).split("\t")[0] || undefined;
  }

  /** Pushes a fix to its own branch, only if that branch is still at `expected`, or still missing. */
  pushFix(key: string, commit: string, expected: string | undefined): void {
    const branch = branchRef(key);
    this.#remote("push", "--quiet", `--force-with-lease=${branch}:${expected ?? ""}`, "origin", `${commit}:${branch}`);
  }

  /** Whether `commit` is `later` or one of its ancestors. False for a commit that is not known here yet. */
  isPartOf(commit: string, later: string): boolean {
    try {
      git(this.#root, "merge-base", "--is-ancestor", commit, later);
      return true;
    } catch (error) {
      if ([1, 128].includes((error as { status?: number }).status ?? 0)) return false;
      throw error;
    }
  }

  /** Runs a git command that talks to GitHub. Anything but a refusal by GitHub is an outage. */
  #remote(...args: string[]): string {
    try {
      return git(this.#root, ...args);
    } catch (error) {
      const { stderr = "", message } = error as { stderr?: string; message: string };
      const text = `git ${args[0]}: ${stderr.trim() || message}`.slice(0, 500);
      throw stderr.includes("[remote rejected]") ? new Error(text) : new OutageError("GitHub problem", text);
    }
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

  /**
   * Readies the branch and worktree of an issue's rework, which starts from `tip`, the end of night/combined.
   * A rework commit on exactly that tip is kept. The branch of the first fix is not touched.
   */
  prepareRework(key: string, tip: string): PreparedFix {
    const worktree = this.openWorktree(key, true);
    const head = this.head(worktree);
    // Everything above the base came from night/combined or is the rework itself, so Night Shift committed all of it.
    if (this.#hasOthersCommits(worktree, this.#base)) throw new NeedsHumanError(`Branch night/${fixBranch(key, true)} has commits that Night Shift did not make`);
    if (head !== tip && this.#findFix(key, true)?.commit === head && this.parent(head) === tip) {
      this.reset(worktree, head);
      return { worktree, base: tip, commit: head };
    }
    this.reset(worktree, tip);
    return { worktree, base: tip, commit: undefined };
  }

  /** Opens the worktree of the issue's fix, or of its rework, creating it and its branch when missing. */
  openWorktree(key: string, rework = false): string {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(key) || key === COMBINED) throw new NeedsHumanError(`Issue key is not usable as a branch name: ${key}`);
    return this.#open(fixBranch(key, rework));
  }

  /** The fix commit on an issue's branch, or undefined when the branch or the commit is gone. */
  fixCommit(key: string, rework = false): string | undefined {
    return git(this.#root, "for-each-ref", branchRef(fixBranch(key, rework))) === "" ? undefined : this.#findFix(key, rework)?.commit;
  }

  /** Opens the worktree of `night/combined` with the branch at `tip`. Refuses to drop anyone else's commits. */
  openCombined(tip: string): string {
    const worktree = this.#open(COMBINED);
    if (this.#hasOthersCommits(worktree, tip)) throw new NeedsHumanError("Branch night/combined has commits that Night Shift did not make");
    this.reset(worktree, tip);
    return worktree;
  }

  #hasOthersCommits(worktree: string, since: string): boolean {
    const committers = git(worktree, "log", "--format=%ce", `${since}..HEAD`).split("\n").filter(Boolean);
    return committers.some((email) => email !== EMAIL);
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

  #open(name: string): string {
    const worktree = join(`${this.#root}-worktrees`, name);
    if (!existsSync(worktree)) {
      git(this.#root, "worktree", "prune");
      const exists = git(this.#root, "for-each-ref", branchRef(name)) !== "";
      if (exists) git(this.#root, "worktree", "add", "--quiet", worktree, `night/${name}`);
      else git(this.#root, "worktree", "add", "--quiet", "--no-track", "-b", `night/${name}`, worktree, this.#base);
    }
    this.#assertOnBranch(worktree, name);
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
  commitFix(worktree: string, issue: Issue, attempt: number, rework = false): string | undefined {
    this.#assertOnBranch(worktree, fixBranch(issue.key, rework));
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

  #assertOnBranch(worktree: string, name: string): void {
    const top = realpathSync(git(worktree, "rev-parse", "--show-toplevel").trim());
    const branch = git(worktree, "rev-parse", "--symbolic-full-name", "HEAD").trim();
    if (top !== worktree || branch !== branchRef(name)) {
      throw new NeedsHumanError(`${worktree} is not a worktree on branch night/${name}`);
    }
  }

  #findFix(key: string, rework = false): { commit: string; attempt: number } | undefined {
    const trailer = (name: string) => `%(trailers:key=${name},valueonly,separator=%x2C)`;
    const log = git(
      this.#root,
      ...["log", `--format=%H|${trailer("Night-Shift-Issue")}|${trailer("Night-Shift-Attempt")}`],
      ...["--fixed-strings", `--grep=Night-Shift-Issue: ${key}`, branchRef(fixBranch(key, rework))],
    );
    for (const line of log.split("\n")) {
      const [commit, issueKey, attempt] = line.split("|");
      if (commit && issueKey === key) return { commit, attempt: Number(attempt) };
    }
    return undefined;
  }
}

function branchRef(name: string): string {
  return `refs/heads/night/${name}`;
}

function git(cwd: string, ...args: string[]): string {
  // Hooks and signing from the target or the user's settings must not run or prompt overnight.
  const settings = ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", "-c", "core.quotePath=false"];
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  return execFileSync(programPath("git"), [...settings, ...args], {
    cwd,
    env: { ...env, GIT_TERMINAL_PROMPT: "0" },
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    ...(["fetch", "push", "ls-remote"].includes(args[0] ?? "") ? { timeout: REMOTE_TIMEOUT_MS } : {}),
    stdio: ["ignore", "pipe", "pipe"],
  });
}
