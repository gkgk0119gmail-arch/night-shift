// Preloaded into a real `scripts/night.ts` process: a fake clock that survives a kill, and a fake SonarQube.
// NIGHT_SHIFT_FAKE is a folder with sonar.json, a list of raw issues, and the fake tirion's calls.jsonl.
import fs from "node:fs";
import { join } from "node:path";
import { fakeSonarApi } from "../../demo/gate-demo.ts";
import { systemClock } from "../../src/clock.ts";
import { FakeClock } from "../fake-clock.ts";

// Taken now, so the kill points of stop-at.ts do not include this file's own writes.
const { existsSync, readFileSync, renameSync, writeFileSync } = fs;
const dir = process.env["NIGHT_SHIFT_FAKE"] ?? "";
const clockPath = join(dir, "clock.json");
const callsPath = join(dir, "calls.jsonl");

const clock = new FakeClock({
  agentRuns: () => (existsSync(callsPath) ? readFileSync(callsPath, "utf8").split("\n").length - 1 : 0),
  slowness: Number(process.env["NIGHT_SHIFT_SLOWNESS"] ?? 0),
  resume: existsSync(clockPath) ? JSON.parse(readFileSync(clockPath, "utf8")) : undefined,
  persist: (state) => {
    writeFileSync(`${clockPath}.tmp`, JSON.stringify(state));
    renameSync(`${clockPath}.tmp`, clockPath);
  },
});
Object.assign(systemClock, {
  now: () => clock.now(),
  sleepUntil: (time: number, signal?: AbortSignal) => clock.sleepUntil(time, signal),
  every: (ms: number, beat: () => void) => clock.every(ms, beat),
});

// With sonar-gate.json in the folder, SonarQube also analyses pull requests.
const sonar = existsSync(join(dir, "sonar-gate.json")) ? fakeSonarApi(dir, () => clock.now()) : undefined;

globalThis.fetch = async (url) => {
  if (sonar) return Response.json(await sonar(new URL(String(url))));
  const issues = JSON.parse(readFileSync(join(dir, "sonar.json"), "utf8"));
  return Response.json({ paging: { pageIndex: 1, pageSize: 100, total: issues.length }, issues });
};
