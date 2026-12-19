import type { Clock } from "../src/clock.ts";

export interface FakeClockOptions {
  /** Minutes after the start, and how many minutes vanish there, as when a Mac sleeps. */
  readonly sleeps?: readonly { readonly at: number; readonly minutes: number }[];
  /** How many agent runs there were so far. Each one takes `agentMinutes`. */
  readonly agentRuns?: () => number;
  readonly agentMinutes?: number;
  /** Real milliseconds per 30 fake seconds of waiting. 0 waits for nothing. */
  readonly slowness?: number;
  /** Where to continue from, and what to call after each step, so a restarted process can go on. */
  readonly resume?: { readonly time: number; readonly runs: number } | undefined;
  readonly persist?: (state: { time: number; runs: number }) => void;
}

export const NIGHT_START = Date.parse("2026-12-22T13:00:00.000Z");
const MINUTE_MS = 60_000;
const STEP_MS = 30_000;

/** Time that moves only when the night waits or an agent works. Everything else takes none. */
export class FakeClock implements Clock {
  readonly #options: FakeClockOptions;
  readonly #timers = new Set<{ ms: number; next: number; beat: () => void }>();
  #time: number;
  #runs: number;
  #walking = false;

  constructor(options: FakeClockOptions = {}) {
    this.#options = options;
    this.#time = options.resume?.time ?? NIGHT_START;
    this.#runs = options.resume?.runs ?? 0;
  }

  now(): number {
    const runs = this.#options.agentRuns?.() ?? 0;
    if (!this.#walking && runs > this.#runs) {
      const ms = (runs - this.#runs) * (this.#options.agentMinutes ?? 10) * MINUTE_MS;
      this.#runs = runs;
      this.#walk(this.#time + ms);
    }
    return this.#time;
  }

  async sleepUntil(time: number, signal?: AbortSignal): Promise<void> {
    while (this.#time < time && !signal?.aborted) {
      this.#walk(Math.min(time, this.#time + STEP_MS));
      const slowness = this.#options.slowness ?? 0;
      await new Promise((resolve) => (slowness > 0 ? setTimeout(resolve, slowness) : setImmediate(resolve)));
    }
  }

  every(ms: number, beat: () => void): () => void {
    const timer = { ms, next: this.#time + ms, beat };
    this.#timers.add(timer);
    return () => this.#timers.delete(timer);
  }

  #walk(target: number): void {
    this.#walking = true;
    while (this.#time < target) {
      const next = Math.min(target, ...[...this.#timers].map((timer) => timer.next));
      const sleep = this.#options.sleeps?.find(({ at }) => this.#time < NIGHT_START + at * MINUTE_MS && NIGHT_START + at * MINUTE_MS <= next);
      if (sleep) {
        // No timer fires while the Mac sleeps; they all come late.
        this.#time = NIGHT_START + (sleep.at + sleep.minutes) * MINUTE_MS;
        for (const timer of this.#timers) timer.next = this.#time;
      } else this.#time = next;
      this.#options.persist?.({ time: this.#time, runs: this.#runs });
      for (const timer of this.#timers) {
        if (timer.next > this.#time) continue;
        timer.next = this.#time + timer.ms;
        timer.beat();
      }
    }
    this.#walking = false;
  }
}
