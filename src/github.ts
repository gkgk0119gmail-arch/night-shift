import { execFileSync } from "node:child_process";
import { OutageError } from "./night.ts";

/** GitHub answered, and the answer was no. */
export class GitHubError extends Error {
  override readonly name = "GitHubError";
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface PullRequest {
  readonly number: number;
  readonly open: boolean;
  /** The merge commit, when it is merged. */
  readonly merge: string | undefined;
  /** The commit at the end of its branch. */
  readonly head: string;
  /** False when it conflicts with main. Undefined while GitHub has not worked it out. */
  readonly mergeable: boolean | undefined;
  readonly body: string;
}

const TIMEOUT_MS = 60_000;
const SHA = /^[0-9a-f]{40}$/;
/** They would change the account, the host or the repository that gh uses, or make it print requests. */
const GH_SETTINGS = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GH_HOST", "GH_REPO", "GH_DEBUG"];

export function pullUrl(repository: string, number: number): string {
  return `https://github.com/${repository}/pull/${number}`;
}

/**
 * The GitHub API for one repository, through the gh CLI that is signed in on this machine. gh keeps the
 * token to itself. Every text travels as JSON on gh's input, so none can become an argument.
 */
export class GitHub {
  readonly repository: string;
  readonly #command: string;

  constructor(repository: string, command = "gh") {
    this.repository = repository;
    this.#command = command;
  }

  /** The account that gh is signed in with. */
  login(): string {
    return String(this.#api("GET", "user")["login"]);
  }

  /** Why Night Shift must not work on this repository, or undefined when it may. */
  problem(): string | undefined {
    let found: Record<string, unknown>;
    try {
      found = this.#api("GET", `repos/${this.repository}`);
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) return `${this.repository} does not exist on GitHub, or this account cannot see it`;
      throw error;
    }
    // GitHub follows a renamed repository silently, and then this would be another one.
    if (!same(found["full_name"], this.repository)) return `${this.repository} now leads to ${String(found["full_name"])}`;
    if (found["private"] !== false || found["visibility"] !== "public") return `${this.repository} is not public`;
    if (found["archived"] === true) return `${this.repository} is archived`;
    if (found["default_branch"] !== "main") return `The default branch of ${this.repository} is not main`;
    if (record(found["permissions"])["push"] !== true) return `This account may not push to ${this.repository}`;
    return undefined;
  }

  /** Every pull request from a branch of this repository to main, in any state. */
  pulls(branch: string): PullRequest[] {
    const owner = this.repository.split("/")[0]!;
    const query = new URLSearchParams({ state: "all", base: "main", head: `${owner}:${branch}`, per_page: "100" });
    const found: unknown = this.#api("GET", `repos/${this.repository}/pulls?${query}`);
    if (!Array.isArray(found)) throw new OutageError("GitHub problem", "GitHub sent no list of pull requests");
    return found.filter((pull) => {
      const { ref, repo } = record(record(pull)["head"]);
      return ref === branch && same(record(repo)["full_name"], this.repository); // Not from a fork with the same branch name.
    }).map(parsePull);
  }

  pull(number: number): PullRequest {
    return parsePull(this.#api("GET", this.#pull(number)));
  }

  openPull(branch: string, title: string, body: string): PullRequest {
    try {
      return parsePull(this.#api("POST", `repos/${this.repository}/pulls`, { title, body, head: branch, base: "main", maintainer_can_modify: false }));
    } catch (error) {
      // One may have been opened by a gh that outlived a killed Night Shift. The next try finds it.
      if (error instanceof GitHubError && error.status === 422 && /already exists/i.test(error.message)) throw new OutageError("GitHub problem", error.message);
      throw error;
    }
  }

  updatePull(number: number, title: string, body: string): void {
    this.#api("PATCH", this.#pull(number), { title, body });
  }

  /** Merges only if the pull request still ends at `head`: GitHub checks that itself. Returns the merge commit. */
  merge(number: number, head: string, title: string, message: string): string {
    const { merged, sha } = this.#api("PUT", `${this.#pull(number)}/merge`, { sha: head, merge_method: "merge", commit_title: title, commit_message: message });
    if (merged !== true || typeof sha !== "string" || !SHA.test(sha)) throw new OutageError("GitHub problem", "GitHub did not confirm the merge");
    return sha;
  }

  /** Comments on a pull request and closes it. Safe to repeat: `marker` tells whether the comment is there. */
  closePull(number: number, comment: string, marker: string): void {
    const path = `repos/${this.repository}/issues/${number}/comments`;
    const comments: unknown = this.#api("GET", `${path}?per_page=100`);
    const there = Array.isArray(comments) && comments.some((found) => String(record(found)["body"]).includes(marker));
    if (!there) this.#api("POST", path, { body: comment });
    this.#api("PATCH", this.#pull(number), { state: "closed" });
  }

  #pull(number: number): string {
    return `repos/${this.repository}/pulls/${number}`;
  }

  #api(method: "GET" | "POST" | "PATCH" | "PUT", path: string, body?: object): Record<string, unknown> {
    const args = ["api", "--hostname", "github.com", "--method", method, ...(body ? ["--input", "-"] : []), path];
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !GH_SETTINGS.includes(name)));
    let output: string;
    try {
      output = execFileSync(this.#command, args, {
        ...(body ? { input: JSON.stringify(body) } : {}),
        env: { ...env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" },
        encoding: "utf8",
        timeout: TIMEOUT_MS,
        maxBuffer: 64 * 1024 * 1024,
        stdio: [body ? "pipe" : "ignore", "pipe", "pipe"],
      });
    } catch (error) {
      const { stdout = "", stderr = "", message } = error as { stdout?: string; stderr?: string; message: string };
      const status = Number(/\(HTTP (\d{3})\)/.exec(stderr)?.[1] ?? Number.NaN);
      const details = parseErrors(stdout);
      const text = `${stderr.trim() || message}${details ? ` ${details}` : ""}`.slice(0, 500);
      // No status means no answer: no network, no sign-in or no gh. 403 is also GitHub's rate limit.
      if (Number.isNaN(status) || [401, 403, 408, 429].includes(status) || status >= 500) throw new OutageError("GitHub problem", text);
      throw new GitHubError(status, text);
    }
    try {
      const value: unknown = JSON.parse(output);
      if (typeof value === "object" && value !== null) return value as Record<string, unknown>;
    } catch {
      // Reported below.
    }
    throw new OutageError("GitHub problem", `GitHub sent no valid answer to ${method} ${path.split("?")[0]}`);
  }
}

/** What GitHub gives as reasons beside its status, as in `{"errors": [{"message": "..."}]}`. */
function parseErrors(body: string): string {
  try {
    const { errors } = record(JSON.parse(body));
    return Array.isArray(errors) ? errors.map((error) => String(record(error)["message"] ?? "")).filter(Boolean).join("; ") : "";
  } catch {
    return "";
  }
}

function parsePull(value: unknown): PullRequest {
  const { number, state, merged_at: mergedAt, merge_commit_sha: merge, head, mergeable, body } = record(value);
  const { sha } = record(head);
  const merged = typeof mergedAt === "string";
  const valid = typeof number === "number" && Number.isInteger(number) && number > 0 && typeof sha === "string" && SHA.test(sha);
  if (!valid || (merged && !(typeof merge === "string" && SHA.test(merge)))) throw new OutageError("GitHub problem", "GitHub sent a pull request in an unexpected form");
  return {
    number,
    open: state === "open",
    merge: merged ? (merge as string) : undefined,
    head: sha,
    mergeable: typeof mergeable === "boolean" ? mergeable : undefined,
    body: typeof body === "string" ? body : "",
  };
}

function same(name: unknown, repository: string): boolean {
  return typeof name === "string" && name.toLowerCase() === repository.toLowerCase();
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}
