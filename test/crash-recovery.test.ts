import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createDemo, FIXED, isAlive, PASSED, type Scenario } from "../demo/demo-target.ts";
import { readNightLog } from "../src/night-log.ts";
import { StateFile } from "../src/state-file.ts";
import { tempDir } from "./helpers.ts";

const FIX = { files: { "src/calc.py": FIXED } };
const REJECTED = { text: '{"verdict": "rejected", "reason": "Rename it instead."}' };
const SLOW = { slowMs: 60_000 };
const STEPS = ["pick", "fix", "inspect", "record"] as const;
const preload = fileURLToPath(new URL("./fixtures/stop-at.ts", import.meta.url));

function setUp(t: TestContext, scenario: Scenario) {
  const dir = tempDir(t);
  const demo = createDemo(dir, scenario);
  // A remote that would show any push.
  const remote = join(dir, "remote.git");
  demo.git("init", "--quiet", "--bare", remote);
  demo.git("remote", "add", "origin", remote);
  const main = demo.git("rev-parse", "main");
  const marker = join(dir, "marker");

  /** Starts the real command, which stops at the given point if there is one. */
  const start = (stop?: string) => {
    const child = spawn(process.execPath, [...(stop ? ["--import", preload] : []), ...demo.nightShift], {
      env: { ...process.env, ...(stop ? { NIGHT_SHIFT_STOP: stop, NIGHT_SHIFT_MARKER: marker } : {}) },
      stdio: ["ignore", "ignore", "pipe"],
    });
    t.after(() => child.kill("SIGKILL"));
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    const ended = once(child, "close").then(([code, signal]) => ({ code: code as number | null, signal: signal as string | null, stderr }));
    const until = async (ready: () => boolean) => {
      for (const deadline = Date.now() + 30_000; !ready(); await sleep(20)) {
        assert.equal(child.exitCode, null, `Night Shift ended early: ${stderr}`);
        assert.ok(Date.now() < deadline, "Night Shift did not get there in time");
      }
    };
    return { child, ended, until };
  };
  const entries = () => readNightLog(demo.logPath).entries;
  return {
    ...demo,
    marker,
    start,
    entries,
    steps: (step: string) => entries().filter((entry) => entry.event === "step" && entry.step === step),
    roles: () => demo.calls().map((call) => call.role),
    item: () => new StateFile(join(demo.stateDir, "night.json")).load()?.queue[0],
    /** What must hold after any kill and restart. */
    assertRecovered: (context?: string) => {
      assert.equal(demo.git("rev-list", "--count", "main..night/DEMO-1"), "1", context);
      assert.equal(demo.git("show", "night/DEMO-1:src/calc.py"), FIXED.trim(), context);
      assert.equal(demo.git("rev-parse", "main", "night-base"), `${main}\n${main}`, context);
      assert.equal(demo.git("ls-remote", "origin"), "", context);
      assert.deepEqual(demo.calls().filter((call) => isAlive(call.pid)), [], context);
      assert.deepEqual(readdirSync(join(demo.stateDir, "children")), [], context);
      assert.equal(existsSync(join(demo.stateDir, "checkpoint.json")), false, context);
    },
  };
}

for (const [killed, scenario, roles] of [
  ["pick", { fixer: [FIX], inspector: [PASSED] }, ["fixer", "inspector"]],
  ["fix", { fixer: [{ ...FIX, ...SLOW }, FIX], inspector: [PASSED] }, ["fixer", "fixer", "inspector"]],
  ["inspect", { fixer: [FIX], inspector: [{ ...PASSED, ...SLOW }, PASSED] }, ["fixer", "inspector", "inspector"]],
  ["record", { fixer: [FIX], inspector: [PASSED] }, ["fixer", "inspector"]],
] as const) {
  test(`recovers from SIGKILL during ${killed}`, async (t) => {
    const s = setUp(t, scenario);
    const agent = killed === "fix" ? "fixer" : killed === "inspect" ? "inspector" : undefined;

    const first = s.start(agent ? undefined : `log:${killed}`);
    await first.until(() => (agent ? s.roles().includes(agent) : existsSync(s.marker)));
    first.child.kill("SIGKILL");
    assert.equal((await first.ended).signal, "SIGKILL");
    const before = s.entries();
    if (agent) assert.equal(isAlive(s.calls().at(-1)!.pid), true, "the agent must outlive Night Shift for this test to mean anything");

    assert.deepEqual(await s.start().ended, { code: 0, signal: null, stderr: "" });

    s.assertRecovered();
    assert.deepEqual([s.item()?.status, s.item()?.rejections], ["done", 0]);
    assert.deepEqual(s.roles(), roles);
    // Every step is logged once: the finished ones before the kill, the others after it.
    const finished = STEPS.slice(0, STEPS.indexOf(killed));
    assert.deepEqual(before.map((entry) => entry.step ?? entry.event), ["run_started", ...finished]);
    const after = s.entries().slice(before.length);
    assert.deepEqual(
      after.map((entry) => (entry.event === "step" ? entry.step : entry.event)),
      ["run_interrupted", "run_resumed", ...STEPS.slice(finished.length), "run_finished"],
    );
    assert.deepEqual([after[0]?.step, after[1]?.step], [killed, killed]);
    const leftover = agent ? `; stopped leftover ${agent}` : "";
    assert.match(after[1]?.message ?? "", new RegExp(`^Continuing from ${killed}${leftover}$`, "i"));
    assert.equal(new Set(s.entries().map((entry) => entry.runId)).size, 1);
  });
}

test("counts a rejection once when killed between saving the queue and clearing the checkpoint", async (t) => {
  const s = setUp(t, { fixer: [FIX, FIX], inspector: [REJECTED, PASSED] });
  assert.equal((await s.start("clear").ended).signal, "SIGKILL");
  assert.deepEqual([s.item()?.status, s.item()?.rejections], ["pending", 1]);
  assert.equal(existsSync(join(s.stateDir, "checkpoint.json")), true);

  assert.deepEqual(await s.start().ended, { code: 0, signal: null, stderr: "" });

  s.assertRecovered();
  assert.deepEqual([s.item()?.status, s.item()?.rejections], ["done", 1]);
  assert.deepEqual(s.steps("record").map(({ attempt, result }) => [attempt, result]), [[1, "rejected"], [2, "passed"]]);
  assert.match(s.entries().find((entry) => entry.event === "run_resumed")?.message ?? "", /already recorded/);
});

test("recovers from SIGKILL after every file change and every external command", { timeout: 2_400_000 }, async (t) => {
  const scenario = { fixer: [FIX, FIX], inspector: [PASSED, PASSED] };
  const whole = setUp(t, scenario);
  assert.equal((await whole.start("after:0").ended).code, 0);
  const total = Number(readFileSync(whole.marker, "utf8"));
  assert.ok(total > 50, `only ${total} points found`);

  let next = 1;
  const worker = async () => {
    while (next <= total) {
      const point = next++;
      const context = `killed after operation ${point} of ${total}`;
      const s = setUp(t, scenario);
      assert.equal((await s.start(`after:${point}`).ended).signal, "SIGKILL", context);
      const restarted = await s.start().ended;
      assert.equal(restarted.code, 0, `${context}: ${restarted.stderr}`);

      s.assertRecovered(context);
      assert.equal(s.item()?.status, "done", context);
      assert.equal(s.steps("record").length, 1, context);
    }
  };
  await Promise.all(Array.from({ length: Math.max(2, Math.floor(availableParallelism() / 2)) }, worker));
  t.diagnostic(`${total} kill points`);
});

test("allows one Night Shift at a time, and a killed one does not block the next", async (t) => {
  const s = setUp(t, { fixer: [FIX], inspector: [PASSED] });
  const first = s.start("log:pick");
  await first.until(() => existsSync(s.marker));
  const log = readFileSync(s.logPath, "utf8");

  const second = await s.start().ended;
  assert.equal(second.code, 1);
  assert.match(second.stderr, /already running/);
  assert.equal(readFileSync(s.logPath, "utf8"), log);

  first.child.kill("SIGKILL");
  await first.ended;
  assert.equal((await s.start().ended).code, 0);
});

test("starts a new run after a finished one", async (t) => {
  const s = setUp(t, { fixer: [FIX], inspector: [PASSED] });
  await s.start().ended;
  assert.equal((await s.start().ended).code, 0);

  const events = s.entries().filter((entry) => entry.event !== "step").map((entry) => entry.event);
  assert.deepEqual(events, ["run_started", "run_finished", "run_started", "run_finished"]);
  assert.equal(new Set(s.entries().map((entry) => entry.runId)).size, 2);
  assert.deepEqual(s.roles(), ["fixer", "inspector"]);
});

test("the crash demo ends with a passing verdict", () => {
  const script = fileURLToPath(new URL("../scripts/crash-demo.ts", import.meta.url));
  const output = execFileSync(process.execPath, [script], { encoding: "utf8" });
  assert.match(output, /^RECOVERED/m);
  assert.doesNotMatch(output, /FAIL/);
});
