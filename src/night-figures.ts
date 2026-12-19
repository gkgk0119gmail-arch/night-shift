import type { LogEntry } from "./night-log.ts";

/** Counted towards the cost limit for each agent run whose cost is not fully known. */
export const UNPRICED_ALLOWANCE_USD = 0.5;

export interface Spending {
  readonly knownUsd: number;
  /** Agent runs whose cost is not fully known, including ones cut off by a kill. */
  readonly incomplete: number;
  /** What the cost limit is compared with. */
  readonly countedUsd: number;
}

export function spending(entries: readonly LogEntry[]): Spending {
  const runs = entries.filter((entry) => entry.agent !== null);
  const knownUsd = runs.reduce((sum, entry) => sum + (entry.costUsd ?? entry.costMinUsd ?? 0), 0);
  const incomplete = runs.filter((entry) => entry.costUsd === null).length;
  return { knownUsd, incomplete, countedUsd: knownUsd + incomplete * UNPRICED_ALLOWANCE_USD };
}

export interface Gap {
  readonly from: number;
  readonly to: number;
  readonly killed: boolean;
}

export interface Timeline {
  readonly start: number;
  readonly end: number;
  readonly workingMs: number;
  /** Time spent waiting, by reason. */
  readonly waits: ReadonlyMap<string, { readonly count: number; readonly ms: number }>;
  readonly gaps: readonly Gap[];
  /** The longest time without a gap. */
  readonly longestMs: number;
}

/** Splits a run into working, waiting and lost time, from its log entries alone. Each moment counts once. */
export function timeline(entries: readonly LogEntry[]): Timeline {
  const start = Date.parse(entries[0]?.time ?? "");
  const waits = new Map<string, { count: number; ms: number }>();
  const gaps: Gap[] = [];
  let at = start;
  let unbrokenSince = start;
  let workingMs = 0;
  let longestMs = 0;
  let wait: { count: number; ms: number } | undefined;

  const advance = (to: number) => {
    const ms = Math.max(0, to - at);
    if (wait) wait.ms += ms;
    else workingMs += ms;
    at = Math.max(at, to);
    longestMs = Math.max(longestMs, at - unbrokenSince);
  };
  for (const { event, time, from, reason = "" } of entries) {
    const now = Date.parse(time);
    const killed = event === "run_interrupted";
    if (killed || event === "gap") {
      // After a kill, the last entry is the last proof of life.
      if (!killed) advance(Date.parse(from ?? time));
      gaps.push({ from: at, to: Math.max(at, now), killed });
      at = unbrokenSince = Math.max(at, now);
      if (killed) wait = undefined;
      continue;
    }
    advance(now);
    if (event === "wait_started") {
      wait = waits.get(reason) ?? { count: 0, ms: 0 };
      wait.count++;
      waits.set(reason, wait);
    } else if (event === "wait_ended") wait = undefined;
  }
  return { start, end: at, workingMs, waits, gaps, longestMs };
}
