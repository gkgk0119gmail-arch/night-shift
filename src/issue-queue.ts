/** The fields of a SonarQube issue that the agents need. */
export interface Issue {
  readonly key: string;
  readonly rule: string;
  readonly severity: string;
  readonly component: string;
  readonly message: string;
  readonly line?: number;
}

export type IssueStatus = "pending" | "in_progress" | "done" | "needs_human";

/** The one extra try for a passed fix that could not be added to night/combined. It starts from the tip of that branch. */
export interface Rework {
  /** Why the fix was left out, or, once the rework failed, why it failed. */
  readonly reason: string;
  /** Missing until it is over. `covered` means night/combined already resolves the issue, so there is no new commit. */
  readonly result?: "passed" | "covered" | "failed";
}

/** A fix on its way through a pull request and SonarQube Cloud's quality gate. Used only with a gate. */
export interface Pull {
  /** Every commit Night Shift pushed for the issue, or was about to. The last one counts. */
  readonly commits: readonly string[];
  /** Why the Inspector passed the last one. */
  readonly inspector: string;
  /** What comes next for the last commit. */
  readonly stage: "pushing" | "analysis" | "merging" | "confirming";
  /** When the stage began, for judging whether an analysis is late. */
  readonly since: string;
  readonly number?: number | undefined;
  readonly gatePassed?: true | undefined;
  /** The merge commit on main. */
  readonly merge?: string | undefined;
  /** The analysis of main still listed the issue when it was first read. */
  readonly seenOpen?: true | undefined;
  /** How it ended for the last commit. Only `confirmed` means fixed. */
  readonly result?: "confirmed" | "failed" | "still_open" | "handed_over" | undefined;
  readonly finding?: string | undefined;
  /** What became of the pull request after the last failure. */
  readonly closed?: "closed" | "gave_up" | undefined;
}

export interface QueueItem {
  readonly issue: Issue;
  readonly status: IssueStatus;
  /** How many times the Inspector rejected a fix. A crash does not count. */
  readonly rejections: number;
  readonly lastRejectionReason?: string;
  /**
   * Set once the fix gets its rework, and never removed, so there is only ever one. The first fix stays
   * good whatever happens: a finished rework always leaves the issue `done`.
   */
  readonly rework?: Rework;
  readonly pull?: Pull;
  /** SonarQube no longer listed the issue as open when its turn came, so no agent worked on it. */
  readonly alreadyClosed?: true;
}

/** A rejected issue is retried once; the next rejection hands it to a person. */
export const MAX_REJECTIONS = 2;

/**
 * First-in, first-out issue queue with at most one issue in progress.
 * It does no I/O: persist `items()` after each change and pass them back to the constructor on restart.
 */
export class IssueQueue {
  readonly #items = new Map<string, QueueItem>();

  constructor(items: readonly QueueItem[] = []) {
    for (const item of items) {
      if (this.#items.has(item.issue.key)) {
        throw new Error(`Duplicate issue in queue: ${item.issue.key}`);
      }
      this.#items.set(item.issue.key, structuredClone(item));
    }
    if (items.filter((item) => item.status === "in_progress").length > 1) {
      throw new Error("Only one issue can be in progress");
    }
  }

  /** Adds issues not already known, whatever their status. Returns how many were added. */
  add(issues: readonly Issue[]): number {
    const before = this.#items.size;
    for (const issue of issues) {
      if (!this.#items.has(issue.key)) {
        this.#items.set(issue.key, { issue: structuredClone(issue), status: "pending", rejections: 0 });
      }
    }
    return this.#items.size - before;
  }

  /**
   * Returns the issue to work on and marks it in progress. An issue left in progress by a crash is
   * returned again before any pending one, and reworks wait until every new issue had its turn.
   * Returns undefined when nothing is left.
   */
  pick(): QueueItem | undefined {
    const items = [...this.#items.values()];
    const active = items.find((item) => item.status === "in_progress");
    if (active) return structuredClone(active);
    const pending = items.filter((item) => item.status === "pending");
    const next = pending.find((item) => !item.rework) ?? pending[0];
    return next && this.#update({ ...next, status: "in_progress" });
  }

  /** Queues the one rework of a passed fix. */
  requestRework(key: string, reason: string): QueueItem {
    const item = this.#items.get(key);
    if (item?.status !== "done" || item.rework) throw new Error(`Issue ${key} cannot get a rework`);
    return this.#update({ ...item, status: "pending", rework: { reason } });
  }

  /** Night/combined starts anew, so reworks made for the old one mean nothing. One in progress is left alone. */
  forgetReworks(): void {
    for (const { rework, ...item } of this.items()) {
      if (rework && item.status !== "in_progress") this.#update({ ...item, status: "done" });
    }
  }

  /** Records that the Inspector passed the fix. `covered` is for a rework that had nothing left to change. */
  pass(key: string, covered = false): QueueItem {
    const item = this.#inProgress(key);
    const rework = item.rework && { rework: { ...item.rework, result: covered ? "covered" : "passed" } as const };
    return this.#update({ ...item, ...rework, status: "done" });
  }

  /** Records a rejection. The issue keeps its place for one retry, then needs a person. A rework has no retry. */
  reject(key: string, reason: string): QueueItem {
    const item = this.#inProgress(key);
    if (item.rework) return this.#failRework(item, reason);
    const rejections = item.rejections + 1;
    return this.#update({
      ...item,
      rejections,
      lastRejectionReason: reason,
      status: rejections >= MAX_REJECTIONS ? "needs_human" : "pending",
    });
  }

  /** Hands an unfinished issue to a person without using up its retry. */
  escalate(key: string, reason: string): QueueItem {
    const item = this.#items.get(key);
    const unfinished = item?.status === "pending" ? item : this.#inProgress(key);
    if (unfinished.rework) return this.#failRework(unfinished, reason);
    return this.#update({ ...unfinished, lastRejectionReason: reason, status: "needs_human" });
  }

  setPull(key: string, pull: Pull): void {
    this.#update({ ...this.#known(key), pull });
  }

  markAlreadyClosed(key: string): void {
    this.#update({ ...this.#inProgress(key), alreadyClosed: true });
  }

  /** Earlier merges move lines. */
  moveLine(key: string, line: number): void {
    const item = this.#known(key);
    this.#update({ ...item, issue: { ...item.issue, line } });
  }

  /** The issue in progress, if there is one. */
  active(): QueueItem | undefined {
    return this.items().find((item) => item.status === "in_progress");
  }

  /** A copy of one item, or undefined for an unknown key. */
  get(key: string): QueueItem | undefined {
    return structuredClone(this.#items.get(key));
  }

  /** A copy of every item, in queue order. */
  items(): QueueItem[] {
    return structuredClone([...this.#items.values()]);
  }

  #failRework(item: QueueItem, reason: string): QueueItem {
    return this.#update({ ...item, status: "done", rework: { reason, result: "failed" } });
  }

  #known(key: string): QueueItem {
    const item = this.#items.get(key);
    if (!item) throw new Error(`Unknown issue: ${key}`);
    return item;
  }

  #inProgress(key: string): QueueItem {
    const item = this.#known(key);
    if (item.status !== "in_progress") throw new Error(`Issue ${key} is ${item.status}, not in_progress`);
    return item;
  }

  #update(item: QueueItem): QueueItem {
    this.#items.set(item.issue.key, item);
    return structuredClone(item);
  }
}
