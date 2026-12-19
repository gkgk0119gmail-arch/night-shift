import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { IssueQueue } from "../src/issue-queue.ts";
import { InvalidStateFileError, StateFile, type NightState } from "../src/state-file.ts";
import { issue, tempDir } from "./helpers.ts";

function state(runId = "run-1"): NightState {
  const queue = new IssueQueue();
  queue.add([issue("A"), issue("B")]);
  queue.pick();
  return { version: 1, runId, startedAt: "2026-12-22T13:00:00.000Z", queue: queue.items() };
}

test("returns undefined when there is no state file", (t) => {
  assert.equal(new StateFile(join(tempDir(t), "night.json")).load(), undefined);
});

test("loads what was saved, creating the folder and replacing older state", (t) => {
  const dir = join(tempDir(t), "state");
  const file = new StateFile(join(dir, "night.json"));

  file.save(state("run-1"));
  file.save(state("run-2"));

  assert.deepEqual(file.load(), state("run-2"));
  assert.deepEqual(readdirSync(dir), ["night.json"]);
});

test("throws on every load of an unusable file and leaves it untouched", (t) => {
  const file = new StateFile(join(tempDir(t), "night.json"));
  const valid = state();
  const unusable = [
    "",
    '{"version":1,"runId":',
    "null",
    "[]",
    JSON.stringify({ ...valid, version: 2 }),
    JSON.stringify({ ...valid, runId: "" }),
    JSON.stringify({ ...valid, startedAt: "tonight" }),
    JSON.stringify({ ...valid, queue: {} }),
    JSON.stringify({ ...valid, queue: [{ ...valid.queue[0], status: "lost" }] }),
    JSON.stringify({ ...valid, queue: [{ ...valid.queue[0], rejections: -1 }] }),
    JSON.stringify({ ...valid, queue: [{ status: "pending", rejections: 0 }] }),
  ];

  for (const text of unusable) {
    writeFileSync(file.path, text);
    assert.throws(() => file.load(), InvalidStateFileError, text);
    assert.throws(() => file.load(), InvalidStateFileError, text);
    assert.equal(readFileSync(file.path, "utf8"), text);
  }
});

test("refuses to save invalid state over good state", (t) => {
  const file = new StateFile(join(tempDir(t), "night.json"));
  file.save(state());

  assert.throws(() => file.save({ ...state(), runId: "" }), InvalidStateFileError);

  assert.deepEqual(file.load(), state());
});

test("reports a failed write and leaves no temp file behind", (t) => {
  const dir = tempDir(t);
  mkdirSync(join(dir, "night.json")); // a folder in the way makes the rename fail

  assert.throws(() => new StateFile(join(dir, "night.json")).save(state()));

  assert.deepEqual(readdirSync(dir), ["night.json"]);
});

test("keeps a complete state file when the process is killed while saving", { timeout: 60_000 }, async (t) => {
  const file = new StateFile(join(tempDir(t), "night.json"));
  const script = fileURLToPath(new URL("./fixtures/save-forever.ts", import.meta.url));

  for (const delay of [0, 3, 7, 13, 29]) {
    const child = spawn(process.execPath, [script, file.path], { stdio: ["ignore", "pipe", "inherit"] });
    t.after(() => child.kill("SIGKILL"));
    const exited = once(child, "exit");
    await Promise.race([
      once(child.stdout, "data"),
      exited.then(() => assert.fail("the writer exited before its first save")),
    ]);
    await sleep(delay);
    child.kill("SIGKILL");
    const [, signal] = await exited;

    assert.equal(signal, "SIGKILL");
    assert.equal(file.load()?.queue.length, 5000);
  }
});
