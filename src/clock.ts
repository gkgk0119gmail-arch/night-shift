import { setTimeout as sleep } from "node:timers/promises";

/** Time as the night sees it. Tests replace it, so a whole night passes in seconds. */
export interface Clock {
  now(): number;
  /** Waits until a time, or until the signal fires. */
  sleepUntil(time: number, signal?: AbortSignal): Promise<void>;
  /** Calls `beat` again and again, `ms` apart. Returns a function that stops it. */
  every(ms: number, beat: () => void): () => void;
}

const SLICE_MS = 30_000;

export const systemClock: Clock = {
  now: () => Date.now(),
  async sleepUntil(time, signal) {
    // In short slices, because a timer stands still while the Mac sleeps.
    while (Date.now() < time && !signal?.aborted) {
      await sleep(Math.min(SLICE_MS, time - Date.now()), undefined, signal ? { signal } : {}).catch(() => {});
    }
  },
  every(ms, beat) {
    const timer = setInterval(beat, ms);
    return () => clearInterval(timer);
  },
};
