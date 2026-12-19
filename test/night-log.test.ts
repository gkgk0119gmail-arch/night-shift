import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { NightLog, readNightLog } from "../src/night-log.ts";
import { tempDir } from "./helpers.ts";

const now = () => new Date("2026-12-22T13:00:00.000Z");

test("writes one JSON line per event with every field", (t) => {
  const path = join(tempDir(t), "logs", "night.jsonl");
  const log = new NightLog(path, "run-1", now);

  log.write({ event: "run_started" });
  log.write({ event: "step", issueKey: "A", agent: "fixer", step: "fix", result: "ok", costUsd: 0.12, message: "line 1\nline 2" });

  const lines = readFileSync(path, "utf8").split("\n");
  assert.equal(lines.length, 3);
  assert.equal(lines[2], "");
  const common = { time: "2026-12-22T13:00:00.000Z", runId: "run-1" };
  assert.deepEqual(JSON.parse(lines[0]!), {
    ...common, event: "run_started", issueKey: null, agent: null, step: null, result: null, costUsd: null,
  });
  assert.deepEqual(JSON.parse(lines[1]!), {
    ...common, event: "step", issueKey: "A", agent: "fixer", step: "fix", result: "ok", costUsd: 0.12, message: "line 1\nline 2",
  });
});

test("a new process appends to the existing log", (t) => {
  const path = join(tempDir(t), "night.jsonl");
  new NightLog(path, "run-1").write({ event: "run_started" });
  new NightLog(path, "run-1").write({ event: "run_resumed" });

  assert.deepEqual(readNightLog(path).entries.map((entry) => entry.event), ["run_started", "run_resumed"]);
});

test("keeps a line torn by a kill apart from the next entry and reports it", (t) => {
  const path = join(tempDir(t), "night.jsonl");
  const log = new NightLog(path, "run-1");
  log.write({ event: "run_started" });
  appendFileSync(path, '{"time":"2026-12-2');

  log.write({ event: "run_resumed" });

  const { entries, unreadableLines } = readNightLog(path);
  assert.deepEqual(entries.map((entry) => entry.event), ["run_started", "run_resumed"]);
  assert.deepEqual(unreadableLines, [2]);
});

test("reports lines that are JSON but not objects", (t) => {
  const path = join(tempDir(t), "night.jsonl");
  writeFileSync(path, "null\n[]\n3\n");

  assert.deepEqual(readNightLog(path), { entries: [], unreadableLines: [1, 2, 3] });
});

test("reads a missing log as empty", (t) => {
  assert.deepEqual(readNightLog(join(tempDir(t), "night.jsonl")), { entries: [], unreadableLines: [] });
});

test("refuses a cost that would corrupt the total, and writes nothing", (t) => {
  const path = join(tempDir(t), "night.jsonl");
  const log = new NightLog(path, "run-1");

  for (const costUsd of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
    assert.throws(() => log.write({ event: "step", costUsd }), RangeError);
  }
  assert.equal(existsSync(path), false);
});
