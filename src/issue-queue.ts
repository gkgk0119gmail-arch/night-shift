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

export interface QueueItem {
  readonly issue: Issue;
  readonly status: IssueStatus;
  /** How many times the Inspector rejected a fix. A crash does not count. */
  readonly rejections: number;
  readonly lastRejectionReason?: string;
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
   * returned again before any pending one. Returns undefined when nothing is left.
   */
  pick(): QueueItem | undefined {
    const items = [...this.#items.values()];
    const active = items.find((item) => item.status === "in_progress");
    if (active) return structuredClone(active);
    const next = items.find((item) => item.status === "pending");
    return next && this.#update({ ...next, status: "in_progress" });
  }

  /** Records that the Inspector passed the fix. */
  pass(key: string): QueueItem {
    return this.#update({ ...this.#inProgress(key), status: "done" });
  }

  /** Records a rejection. The issue keeps its place for one retry, then needs a person. */
  reject(key: string, reason: string): QueueItem {
    const item = this.#inProgress(key);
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
    return this.#update({ ...unfinished, lastRejectionReason: reason, status: "needs_human" });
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

  #inProgress(key: string): QueueItem {
    const item = this.#items.get(key);
    if (!item) throw new Error(`Unknown issue: ${key}`);
    if (item.status !== "in_progress") throw new Error(`Issue ${key} is ${item.status}, not in_progress`);
    return item;
  }

  #update(item: QueueItem): QueueItem {
    this.#items.set(item.issue.key, item);
    return structuredClone(item);
  }
}
