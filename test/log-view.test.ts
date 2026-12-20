import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { formatLogLine } from "../src/log-view.ts";
import { NightLog } from "../src/night-log.ts";
import { tempDir } from "./helpers.ts";

const script = fileURLToPath(new URL("../scripts/log.ts", import.meta.url));
const HASH = "0123456789abcdef0123456789abcdef01234567";

function sampleLog(path: string): NightLog {
  const log = new NightLog(path, "run-1", () => new Date(2026, 11, 22, 23, 5, 9));
  log.write({ event: "run_started" });
  log.write({ event: "step", step: "fix", issueKey: "A1", agent: "fixer", result: "ok", costUsd: 0.126, attempt: 2, message: `Created fix commit ${HASH}` });
  log.write({ event: "step", step: "inspect", issueKey: "A1", agent: "inspector", result: "passed", costMinUsd: 0.05, attempt: 3, rework: true });
  return log;
}

test("prints local time, issue, agent, what happened and cost in aligned columns, and changes nothing", (t) => {
  const path = join(tempDir(t), "night.jsonl");
  sampleLog(path);
  appendFileSync(path, '{"time":"2026');
  const before = readFileSync(path);

  const lines = execFileSync(process.execPath, [script, "--log", path], { encoding: "utf8" }).trimEnd().split("\n");

  assert.deepEqual(lines.map((line) => line.replace(/ {2,}/g, " | ")), [
    "time | issue | agent | what happened | cost",
    "12-22 23:05:09 | run started",
    "12-22 23:05:09 | A1 | fixer | fix ok (try 2): Created fix commit 0123456 | $0.13",
    "12-22 23:05:09 | A1 | inspector | inspect passed (rework) | $0.05+",
    "? | unreadable line, probably cut off by a kill",
  ]);
  const column = lines[0]!.indexOf("what happened");
  assert.deepEqual(lines.slice(1).map((line) => line.slice(column - 2, column + 3)), ["  run", "  fix", "  ins", "  unr"]);
  assert.deepEqual(readFileSync(path), before);
});

test("log text cannot control the terminal or break the columns", () => {
  const line = formatLogLine(JSON.stringify({ time: "x", event: "step", step: "fix", issueKey: "A\u001b[2J", agent: null, message: `a\u001b[31m\n${"b".repeat(500)}` }));
  assert.doesNotMatch(line, /[\p{Cc}]/u);
  assert.ok(line.length <= 140);
});

test("--follow prints what a running night adds, a line at a time", async (t) => {
  const path = join(tempDir(t), "night.jsonl");
  const child = spawn(process.execPath, [script, "--follow", "--log", path], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => child.kill("SIGKILL"));
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => (output += chunk));
  const until = async (text: string) => {
    for (const deadline = Date.now() + 15_000; !output.includes(text); await sleep(20)) assert.ok(Date.now() < deadline, `never printed ${text}`);
  };
  await until("what happened"); // The log does not exist yet.
  sampleLog(path);
  await until("inspect passed");

  const line = JSON.stringify({ time: "2026-12-22T13:00:00.000Z", event: "night_ended", agent: null, result: "ok" });
  appendFileSync(path, line.slice(0, 40));
  await sleep(1_200);
  assert.doesNotMatch(output, /unreadable|night ended/);
  appendFileSync(path, `${line.slice(40)}\n`);
  await until("night ended ok");
  assert.equal(output.match(/run started/g)?.length, 1);

  child.kill("SIGINT");
  await once(child, "exit");
});

test("says so when there is no log", (t) => {
  const path = join(tempDir(t), "none.jsonl");
  assert.throws(() => execFileSync(process.execPath, [script, "--log", path], { encoding: "utf8", stdio: "pipe" }), /There is no log/);
  writeFileSync(path, "");
  assert.equal(execFileSync(process.execPath, [script, "--log", path], { encoding: "utf8" }).trimEnd().split("\n").length, 1);
});
