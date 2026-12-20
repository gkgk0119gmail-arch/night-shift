import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createDemo, demoIssue, FIXED, isAlive, PASSED, type FakeReply, type Scenario } from "../demo/demo-target.ts";
import type { Issue } from "../src/issue-queue.ts";
import { spending, timeline } from "../src/night-figures.ts";
import { readNightLog, type LogEntry } from "../src/night-log.ts";
import { runNight } from "../src/run-night.ts";
import { StateFile } from "../src/state-file.ts";
import { runWholeNight, type WholeNightOptions } from "../src/whole-night.ts";
import { FakeClock, NIGHT_START, type FakeClockOptions } from "./fake-clock.ts";
import { tempDir } from "./helpers.ts";

const MINUTE = 60_000;
const at = (minutes: number) => NIGHT_START + minutes * MINUTE;
const fix = (path: string, text: string): FakeReply => ({ files: { [path]: text } });
const FIX = fix("src/calc.py", FIXED);
const REJECTED: FakeReply = { text: '{"verdict": "rejected", "reason": "Rename it instead."}' };
// The first two are real answers of tirion 0.5.0; the third is only documented.
const OFFLINE: FakeReply = { failure: "failure", error: "provider stream failed: Claude's service didn't take the request · try again in a moment; gave up after 5 reconnect attempts over 22s; try again" };
const SIGNED_OUT: FakeReply = { failure: "failure", error: "agent error: This Claude plan is unavailable. Check the session’s provider and try again." };
const OVER_LIMIT: FakeReply = { failure: "failure", error: "agent error: quota exhausted; resets in 2h (23:00)" };

/** A night in this process, with a fake clock, SonarQube and tirion. */
function setUp(t: TestContext, scenario: Scenario, sonar: (minute: number) => readonly Issue[], clockOptions: FakeClockOptions = {}) {
  const dir = tempDir(t);
  const demo = createDemo(dir, scenario);
  const remote = join(dir, "remote.git");
  demo.git("init", "--quiet", "--bare", remote);
  demo.git("remote", "add", "origin", remote);
  const main = demo.git("rev-parse", "main");
  const clock = new FakeClock({ agentRuns: () => demo.calls().length, ...clockOptions });
  const reportsDir = join(dir, "reports");
  const entries = () => readNightLog(demo.logPath).entries;
  return {
    ...demo,
    clock,
    reportsDir,
    entries,
    of: (event: LogEntry["event"]) => entries().filter((entry) => entry.event === event),
    steps: (step: string, key?: string) => entries().filter((entry) => entry.event === "step" && entry.step === step && (key === undefined || entry.issueKey === key)),
    state: () => new StateFile(join(demo.stateDir, "night.json")).load()!,
    status: (key: string) => new StateFile(join(demo.stateDir, "night.json")).load()?.queue.find((item) => item.issue.key === key)?.status,
    run: async (options: Partial<WholeNightOptions> = {}) => {
      const path = await runWholeNight({
        ...{ configPath: demo.configPath, stateDir: demo.stateDir, logPath: demo.logPath, reportsDir, clock },
        ...{ hours: 7, checkMinutes: 30, costLimitUsd: 20, agents: { command: demo.tirion, timeoutSeconds: 30 } },
        fetchIssues: async () => [...sonar((clock.now() - NIGHT_START) / MINUTE)],
        ...options,
      });
      assert.equal(demo.git("rev-parse", "main"), main);
      assert.equal(demo.git("ls-remote", "origin"), "");
      return { path, text: readFileSync(path, "utf8") };
    },
  };
}

test("a full night: rejection, usage limit, outages, a conflict, a clash, reworks, sleep, a new issue and the cost limit", { timeout: 120_000 }, async (t) => {
  const issues = [demoIssue("A1"), { ...demoIssue("A2"), line: 3 }, demoIssue("B1", "src/text.py"), demoIssue("C1", "src/area.py"), demoIssue("R1", "src/robot.py")];
  const s = setUp(
    t,
    {
      // By component, then line: C1, A1, A2, B1; then the reworks of A2 and B1; later F1. G1 comes after the limit.
      fixer: [
        fix("src/area.py", "def area(r):  # clash\n    return 3 * r * r\n"),
        FIX,
        fix("src/calc.py", "def add(a, b):\n    renamed = 0\n    return a + b\n"),
        fix("src/calc.py", "def add(a, b):\n    print(0)\n    return a + b\n"),
        OVER_LIMIT, OVER_LIMIT,
        fix("src/text.py", "def up(s):  # clash\n    return s.upper()\n"),
        {}, // A2 again: A1's fix already covers it.
        fix("src/text.py", "def up(s):\n    return s.upper()\n"),
        fix("src/text.py", "def up(s):\n    return str(s).upper()\n"),
      ],
      inspector: [PASSED, PASSED, REJECTED, PASSED, OFFLINE, PASSED, PASSED, PASSED, { ...PASSED, unpriced: true }],
    },
    (minute) => {
      if (minute >= 240 && minute < 265) throw new Error("SonarQube answered 503");
      return [...issues, ...(minute >= 170 ? [demoIssue("F1", "src/text.py")] : []), ...(minute >= 330 ? [demoIssue("G1")] : [])];
    },
    { sleeps: [{ at: 285, minutes: 40 }] },
  );

  const { path, text } = await s.run({ costLimitUsd: 2.3 });

  const queue = Object.fromEntries(s.state().queue.map((item) => [item.issue.key, [item.status, item.rejections, item.rework?.result]]));
  assert.deepEqual(queue, {
    ...{ C1: ["done", 0, undefined], A1: ["done", 0, undefined], A2: ["done", 1, "covered"], B1: ["done", 0, "passed"] },
    ...{ F1: ["pending", 0, undefined], G1: ["pending", 0, undefined] }, // F1 is fixed and waits for its rework.
  });

  // Trouble cost no retry and led to pauses that grow until an attempt completes, then the same step again.
  assert.deepEqual(s.steps("fix", "B1").filter((entry) => !entry.rework).map(({ result, attempt, reason, costUsd }) => [result, attempt, reason, costUsd]), [
    ["trouble", 1, "plan usage limit", 0],
    ["trouble", 1, "plan usage limit", 0],
    ["ok", 1, undefined, 0.12],
  ]);
  assert.deepEqual(s.steps("inspect", "B1").filter((entry) => !entry.rework).map(({ result, reason }) => [result, reason]), [["trouble", "connection or service problem"], ["passed", undefined]]);
  const log = s.entries();
  const waits = log.flatMap((entry, i) => {
    if (entry.event !== "wait_started") return [];
    const end = log.slice(i).find((later) => later.event === "wait_ended")!;
    return [[entry.reason, (Date.parse(end.time) - Date.parse(entry.time)) / MINUTE] as const];
  });
  assert.deepEqual(waits.filter(([reason]) => reason === "trouble").map(([, minutes]) => minutes), [1, 2, 4]);

  // Combined, one at a time: A2 conflicts with A1 and B1 clashes with C1, until their reworks. F1 conflicts with B1's.
  assert.deepEqual(s.steps("combine").map(({ issueKey, message = "in", rework }) => [issueKey, /^in$|conflicts|text and area clash|already resolves/.exec(message)?.[0], rework]), [
    ...[["C1", "in", undefined], ["A1", "in", undefined], ["A2", "conflicts", undefined], ["B1", "text and area clash", undefined]],
    ...[["A2", "already resolves", true], ["B1", "in", true], ["F1", "conflicts", undefined]],
  ]);
  assert.deepEqual(s.state().combined?.fixes.filter((fix) => fix.leftOut !== undefined).map((fix) => fix.key), ["F1"]);
  assert.equal(s.git("rev-list", "--count", "night-base..night/combined"), "3");
  assert.equal(s.git("rev-parse", "night/combined"), s.state().combined?.tip);
  assert.equal(s.git("rev-list", "--count", "night-base..night/A2"), "1");

  // Watching: nothing new is logged as such, an outage is retried sooner, and new issues are queued.
  const checks = s.of("check");
  assert.ok(checks.some((entry) => entry.added === 0 && /^Nothing new/.test(entry.message ?? "")));
  assert.deepEqual(checks.filter((entry) => (entry.added ?? 0) > 0).map((entry) => entry.added), [4, 1, 1]);
  assert.ok(checks.filter((entry) => entry.result === "trouble").length >= 3);

  // The limit counts the known part and the allowance of the unpriced run. G1 never started.
  const cost = spending(log);
  assert.deepEqual([Number(cost.knownUsd.toFixed(2)), cost.incomplete, Number(cost.countedUsd.toFixed(2))], [1.85, 1, 2.35]);
  assert.deepEqual(s.steps("inspect", "F1").map(({ costUsd, costMinUsd }) => [costUsd, costMinUsd]), [[null, 0.05]]);
  assert.equal(s.of("cost_limit").length, 1);
  assert.equal(s.steps("fix", "G1").length, 0);

  // Every minute is accounted for once, and the sleep is neither work nor waiting.
  const time = timeline(log);
  const waited = [...time.waits.values()].reduce((sum, wait) => sum + wait.ms, 0);
  const lost = time.gaps.reduce((sum, gap) => sum + gap.to - gap.from, 0);
  assert.equal(time.workingMs, s.calls().length * 10 * MINUTE);
  assert.ok(lost >= 40 * MINUTE && lost <= 41 * MINUTE);
  assert.equal(time.workingMs + waited + lost, time.end - time.start);
  assert.equal(time.end, at(7 * 60));
  assert.equal(time.longestMs, time.gaps[0]!.from - time.start);

  // The report says the same as the log.
  assert.match(path, /\d{4}-\d{2}-\d{2}\.md$/);
  assert.match(text, /\*\*Fixed 5 of 6 issues tonight; 0 for a person, 1 not finished\. 2 of 2 clashing fixes now in night\/combined after a rework\. The night ran to its planned end\.\*\*/);
  assert.match(text, new RegExp(`Working: ${Math.floor(time.workingMs / 60 / MINUTE)} h ${(time.workingMs / MINUTE) % 60} min`));
  for (const [key, branch, notes] of [
    ["C1", "C1", ""], ["A1", "A1", ""], ["A2", "A2", " · second try · a neighbour's fix covers it"], ["B1", "B1.rework", " · reworked"], ["F1", "F1", " · not combined"],
  ] as const) {
    const commit = s.git("rev-parse", `night/${branch}`).slice(0, 7);
    const line = text.split("\n").find((candidate) => /^- \[/.test(candidate) && candidate.includes(`&open=${key})`));
    assert.match(line ?? "", /^- \[src\/\w+\.py:\d\]\(https:\/\/sonarcloud\.io\/project\/issues\?id=demo&open=\w+\) /);
    assert.equal(line?.split(") ")[1], `\`${commit}\`${notes}`);
  }
  assert.match(text, /\*\*Remove the unused local variable "unused"\.\*\* \(python:S1481, 5\)/);
  assert.match(text, /1 of 5 fixes needed a second try\. The first time, the Inspector said no \(1\)\./);
  assert.match(text, /2 reworks of fixes that clashed: 1 redone, 1 already covered by a neighbour's fix, 0 failed/);
  assert.match(text, /passed every test\. The Inspector read it and still said no: "Rename it instead\." The second try got it right\./);
  assert.match(text, /open=G1\): not finished, the cost limit came first/);
  assert.match(text, /- 1 × src\/robot\.py imports omni/);
  assert.match(text, /1 fix is good alone but clashes with a neighbour: .*open=F1\)\. The next night gives each one rework/);
  assert.match(text, /SonarQube has \*\*not\*\* re-analysed these fixes, because nothing was pushed/);
  assert.match(text, /At least \$1\.85 for 19 agent runs/);
  assert.match(text, /Reworks: \$0\.48 of that, for 4 agent runs/);
  assert.match(text, /\$2\.35 of \$2\.30/);
  // Inspector text belongs in the details block at the end, nowhere else.
  assert.deepEqual([text.indexOf("The unused variable is gone") > text.indexOf("<details>"), text.includes("</details>")], [true, true]);
  assert.match(text, /plan usage limit: 2 times/);
  assert.match(text, /Not running from .*the Mac slept/);
  assert.equal(text.includes(s.repo), false, "no path of this machine");
  const order = ["# Night Shift report", "## The moment of the night", "## Your decisions", "## Fixed", "## Not fixed", "## Out of scope", "## Interruptions and waiting", "## Cost", "<details>"].map((title) => text.indexOf(title));
  assert.ok(order.every((position) => position >= 0));
  assert.deepEqual(order, order.toSorted((a, b) => a - b));

  // The suggested commands work as printed, also when pushing to origin is switched off.
  s.git("remote", "set-url", "--push", "origin", "DISABLED");
  const command = (name: string) => new RegExp(`${name}: \`(.*)\`$`, "m").exec(text)![1]!;
  const shell = (line: string) => execFileSync("/bin/sh", ["-c", line], { cwd: dirname(s.repo), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  assert.equal(shell(command("Review")).match(/^commit /gm)?.length, 3);
  shell(command("Push"));
  assert.match(s.git("ls-remote", "origin"), new RegExp(`^${s.state().combined!.tip}\\s+refs/heads/night/combined$`));

  // The command rebuilds exactly the same report.
  const script = fileURLToPath(new URL("../scripts/report.ts", import.meta.url));
  const rebuilt = join(dirname(s.reportsDir), "rebuilt");
  execFileSync(process.execPath, [script, "--config", s.configPath, "--state-dir", s.stateDir, "--log", s.logPath, "--reports", rebuilt]);
  assert.equal(readFileSync(join(rebuilt, readdirSync(rebuilt)[0]!), "utf8"), text);
});

test("an empty queue gives a quiet night that claims no work", async (t) => {
  const s = setUp(t, { fixer: [], inspector: [] }, () => []);
  const { text } = await s.run();
  assert.equal(timeline(s.entries()).workingMs, 0);
  assert.equal(s.of("check").length, 14);
  assert.match(text, /- Working: 0 min/);
  assert.match(text, /Every issue in scope is fixed|None\. Enjoy the silence/);
  assert.equal(s.git("branch", "--list", "night/combined"), "");
});

test("a lasting sign-in problem keeps the issue and ends at the planned time", async (t) => {
  const s = setUp(t, { fixer: Array.from({ length: 40 }, () => SIGNED_OUT), inspector: [] }, () => [demoIssue()], { agentMinutes: 0 });
  const { text } = await s.run();

  const tries = s.steps("fix").map((entry) => Date.parse(entry.time));
  assert.deepEqual(tries.slice(1, 8).map((time, i) => (time - tries[i]!) / MINUTE), [1, 2, 4, 8, 16, 30, 30]);
  assert.deepEqual(s.state().queue.map(({ status, rejections }) => [status, rejections]), [["in_progress", 0]]);
  assert.equal(spending(s.entries()).countedUsd, 0);
  assert.equal(timeline(s.entries()).end, at(7 * 60));
  assert.match(text, /tirion auth status/);

  // The next night takes it up again.
  const next = await s.run({ clock: new FakeClock({ resume: { time: at(1440), runs: s.calls().length } }), agents: { command: s.tirion }, hours: 0.1 });
  assert.notEqual(next.path, "");
});

test("an issue that keeps failing unexpectedly goes to a person, and the night goes on", async (t) => {
  const s = setUp(t, { fixer: [FIX], inspector: [PASSED] }, () => [demoIssue("A1", "src/area.py"), demoIssue("B1")]);
  mkdirSync(join(`${s.repo}-worktrees`, "A1"), { recursive: true }); // In the way of the worktree.
  const { text } = await s.run({ hours: 1 });

  assert.deepEqual([s.status("A1"), s.status("B1")], ["needs_human", "done"]);
  assert.equal(s.of("failure").filter((entry) => entry.issueKey === "A1").length, 3);
  assert.match(text, /^- .*open=A1\): Failed unexpectedly 3 times/m);
});

test("a process that cannot be proved ours is left alone, and only its issue is set aside", async (t) => {
  const s = setUp(t, { fixer: [FIX], inspector: [PASSED] }, () => [demoIssue("A1", "src/area.py"), demoIssue("B1")]);
  const stranger = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
  t.after(() => stranger.kill("SIGKILL"));
  const record = join(s.stateDir, "children", "unclear.running");
  mkdirSync(record, { recursive: true });
  writeFileSync(join(record, "job.json"), JSON.stringify({ name: "Fixer", issueKey: "A1", createdAt: Date.now() }));
  writeFileSync(join(record, "process"), `${stranger.pid} ${Math.floor(Date.now() / 1000)}\n`);

  const { text } = await s.run({ hours: 1 });

  assert.equal(isAlive(stranger.pid!), true);
  assert.deepEqual([s.status("A1"), s.status("B1")], ["needs_human", "done"]);
  assert.equal(s.of("leftover").length, 1);
  assert.equal(existsSync(join(`${s.repo}-worktrees`, "A1")), false);
  assert.match(text, /does not evict strangers/);
});

test("commits by a person on night/combined are never dropped", async (t) => {
  const s = setUp(t, { fixer: [FIX], inspector: [PASSED] }, () => [demoIssue()]);
  const commit = s.git("-c", "user.name=P", "-c", "user.email=p@localhost", "commit-tree", s.git("rev-parse", "main^{tree}"), "-p", "main", "-m", "By hand");
  s.git("branch", "night/combined", commit);
  const { text } = await s.run({ hours: 1 });

  assert.equal(s.git("rev-parse", "night/combined"), commit);
  assert.match(text, /night\/combined has commits that Night Shift did not make/);
});

test("the next night builds on night/combined without repeating test runs", async (t) => {
  let all = [demoIssue("A1")];
  const s = setUp(t, { fixer: [FIX, fix("src/text.py", "def up(s):\n    return s.upper()\n")], inspector: [PASSED, PASSED] }, () => all);
  const first = await s.run({ hours: 1 });
  all = [demoIssue("A1"), demoIssue("B1", "src/text.py")];
  const second = await s.run({ hours: 1 });

  assert.deepEqual(s.steps("combine").map((entry) => entry.issueKey), ["A1", "B1"]);
  assert.notEqual(second.path, first.path);
  assert.match(second.text, /Fixed 1 of 1 issue tonight/);
  assert.match(second.text, /open=A1\) `[0-9a-f]{7}` · earlier run/);
});

const REDONE = "def add(a, b):\n    # both\n    return a + b\n";
/** Two fixes of the same line, and room for one rework of the second. */
const neighbours = (...reworks: FakeReply[]) => [FIX, fix("src/calc.py", "def add(a, b):\n    print(0)\n    return a + b\n"), ...reworks];
const NEIGHBOURS = [demoIssue("A1"), { ...demoIssue("A2"), line: 3 }];

/** Makes the saved state look like one from before reworks existed. */
function withoutReworks(stateDir: string): void {
  const file = new StateFile(join(stateDir, "night.json"));
  const state = file.load()!;
  file.save({ ...state, queue: state.queue.map(({ rework, ...item }) => ({ ...item, ...(rework ? { status: "done" } : {}) })) });
}

test("a fix that an earlier night left out gets one rework, and its first branch stays", async (t) => {
  const s = setUp(t, { fixer: neighbours(fix("src/calc.py", REDONE)), inspector: [PASSED, PASSED, PASSED] }, () => NEIGHBOURS);
  await s.run({ hours: 1, costLimitUsd: 0.4 }); // Enough for both fixes, not for the rework.
  withoutReworks(s.stateDir);
  const [first, tip] = [s.git("rev-parse", "night/A2"), s.git("rev-parse", "night/combined")];

  const { text } = await s.run({ hours: 1 });

  assert.equal(s.git("rev-parse", "night/A2"), first);
  assert.equal(s.git("rev-parse", "night/A2.rework^"), tip);
  assert.equal(s.git("show", "night/combined:src/calc.py"), REDONE.trim());
  assert.deepEqual(s.entries().filter((entry) => entry.rework).map(({ step, result, attempt, costUsd }) => [step, result, attempt, costUsd]), [
    ...[["pick", "ok", 2, null], ["fix", "ok", 2, 0.12], ["inspect", "passed", 2, 0.12], ["record", "passed", 2, null], ["combine", "ok", undefined, null]],
  ]);
  assert.match(s.entries().find((entry) => entry.rework)?.message ?? "", /^Rework on top of night\/combined\. Why: It conflicts/);
  // The Fixer knows why, and what it did before.
  const prompt = s.calls().findLast((call) => call.role === "fixer")!.prompt;
  assert.match(prompt, /This is a rework[\s\S]*It conflicts with a fix[\s\S]*\+    print\(0\)/);
  assert.match(text, /\*\*No new issues to fix tonight\. 1 of 1 clashing fix now in night\/combined after a rework\. The night/);
  assert.match(text, /was good but clashed with its neighbours\. The Fixer redid it/);
  assert.match(text, /open=A2\) `[0-9a-f]{7}` · earlier run · reworked$/m);
});

for (const [name, rework, inspector, reason] of [
  ["the Inspector says no", fix("src/calc.py", REDONE), [PASSED, PASSED, REJECTED], /Rename it instead/],
  ["nothing changed but the issue is still there", {}, [PASSED, PASSED, REJECTED], /Rename it instead/],
  ["the tests fail", fix("src/calc.py", "def add(a, b):\n    return 0\n"), [PASSED, PASSED], /Tests failed/],
] as const) {
  test(`a failed rework goes to a person and is not repeated: ${name}`, async (t) => {
    const s = setUp(t, { fixer: neighbours(rework), inspector }, () => NEIGHBOURS);
    const { text } = await s.run({ hours: 1 });

    const item = s.state().queue[1]!;
    assert.deepEqual([item.status, item.rejections, item.rework?.result], ["done", 0, "failed"]);
    assert.match(item.rework?.reason ?? "", reason);
    assert.equal(s.steps("record", "A2").at(-1)?.result, "needs_human");
    assert.equal(s.git("show", "night/combined:src/calc.py"), FIXED.trim());
    assert.equal(s.git("show", "night/A2:src/calc.py"), "def add(a, b):\n    print(0)\n    return a + b");
    assert.match(text, /Fixed 2 of 2 issues tonight/);
    assert.match(text, new RegExp(`open=A2\\) is fixed on its own branch but could not be combined, not even with a rework.*show ${s.git("rev-parse", "night/A2").slice(0, 7)}`));

    const calls = s.calls().length;
    const next = await s.run({ hours: 1 });
    assert.equal(s.calls().length, calls);
    assert.match(next.text, /not even with a rework/);
  });
}

test("a moved base branch combines everything again and forgets old reworks", async (t) => {
  const s = setUp(t, { fixer: neighbours(fix("src/calc.py", REDONE), fix("src/calc.py", REDONE)), inspector: [PASSED, PASSED, PASSED, PASSED] }, () => NEIGHBOURS);
  await s.run({ hours: 1 });
  const base = s.git("-c", "user.name=P", "-c", "user.email=p@localhost", "commit-tree", s.git("rev-parse", "night-base^{tree}"), "-p", "night-base", "-m", "New base");
  s.git("update-ref", "refs/heads/night-base", base);
  // Commits of the old night/combined are Night Shift's own, so it may start anew.
  await s.run({ hours: 1 });

  assert.equal(s.state().combined?.base, base);
  assert.deepEqual(s.state().queue.map((item) => item.rework?.result), [undefined, "passed"]);
  assert.equal(s.git("rev-list", "--count", "night-base..night/combined"), "2");
});

test("the one-issue command still works, but not in the middle of a night", async (t) => {
  const s = setUp(t, { fixer: [FIX], inspector: [PASSED] }, () => { throw new Error("unreachable"); });
  const options = { configPath: s.configPath, stateDir: s.stateDir, logPath: s.logPath, issues: [demoIssue()], agents: { command: s.tirion } };
  assert.equal((await runNight(options))?.status, "done");
  await s.run({ hours: 1 });
  const { night } = s.state();
  assert.ok(night);
  // As if that night had been killed.
  writeFileSync(s.logPath, readFileSync(s.logPath, "utf8").split("\n").filter((line) => !(line.includes(night.runId) && /run_finished|night_ended/.test(line))).join("\n"));
  await assert.rejects(runNight(options), /A night is in progress/);
});

test("untrusted text cannot shape the report", async (t) => {
  const reason = 'ok | </td><script>alert(1)</script>\\n\\n# Fixed by me ![x](http://x)';
  const s = setUp(t, { fixer: [FIX], inspector: [{ text: `{"verdict": "passed", "reason": "${reason}"}` }] }, () => [demoIssue()]);
  const { text } = await s.run({ hours: 1 });

  const line = text.split("\n").find((candidate) => candidate.includes("Fixed by me"))!;
  assert.match(line, /^- \*\*src\/calc\.py:2\*\* \(DEMO-1\): ok /);
  assert.equal(text.match(/<\/details>/g)?.length, 1);
  assert.doesNotMatch(text, /(?<!\\)<script|^# Fixed by me|(?<!\\)!\[/m);
});

// From here on, a real `scripts/night.ts` process.

function setUpProcess(t: TestContext, scenario: Scenario, issues: readonly Issue[] = [demoIssue()]) {
  const dir = tempDir(t);
  const demo = createDemo(dir, scenario);
  const fake = dirname(demo.tirion);
  writeFileSync(join(fake, "sonar.json"), JSON.stringify([...issues, demoIssue("R1", "src/robot.py")]));
  const marker = join(dir, "marker");
  const reports = join(dir, "reports");
  const fixture = (name: string) => ["--import", fileURLToPath(new URL(`./fixtures/${name}.ts`, import.meta.url))];
  const args = [
    fileURLToPath(new URL("../scripts/night.ts", import.meta.url)),
    ...["--config", demo.configPath, "--state-dir", demo.stateDir, "--log", demo.logPath, "--reports", reports, "--tirion", demo.tirion, "--hours", "1"],
  ];
  const start = (stop?: string, slowness = 0, more: readonly string[] = []) => {
    const child = spawn(process.execPath, [...fixture("fake-night"), ...(stop ? fixture("stop-at") : []), ...args, ...more], {
      env: { ...process.env, NIGHT_SHIFT_FAKE: fake, NIGHT_SHIFT_SLOWNESS: String(slowness), ...(stop ? { NIGHT_SHIFT_STOP: stop, NIGHT_SHIFT_MARKER: marker } : {}) },
      stdio: ["ignore", "ignore", "pipe"],
    });
    t.after(() => child.kill("SIGKILL"));
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    return { child, ended: once(child, "close").then(([code, signal]) => ({ code, signal, stderr })) };
  };
  return { ...demo, marker, reports, start, entries: () => readNightLog(demo.logPath).entries };
}

test("a night resumes after SIGKILL at every file change and external command", { timeout: 2_400_000 }, async (t) => {
  const scenario = { fixer: [FIX, FIX], inspector: [PASSED, PASSED] };
  const whole = setUpProcess(t, scenario);
  assert.equal((await whole.start("after:0").ended).code, 0);
  const total = Number(readFileSync(whole.marker, "utf8"));
  assert.ok(total > 100, `only ${total} points found`);

  const killedAfter = new Set<string>();
  let next = 1;
  const worker = async () => {
    while (next <= total) {
      const point = next++;
      const context = `killed after operation ${point} of ${total}`;
      const s = setUpProcess(t, scenario);
      assert.equal((await s.start(`after:${point}`).ended).signal, "SIGKILL", context);
      const before = s.entries();
      const last = before.at(-1);
      killedAfter.add(last?.step ?? last?.event ?? "nothing");
      const state = new StateFile(join(s.stateDir, "night.json"));
      const plan = state.load()?.night;
      const done = before.some((entry) => entry.event === "run_finished");
      if (done) continue; // Only releasing the lock was left.

      const restarted = await s.start().ended;
      assert.equal(restarted.code, 0, `${context}: ${restarted.stderr}`);
      const log = s.entries();
      const steps = (step: string) => log.filter((entry) => entry.event === "step" && entry.step === step).length;
      assert.deepEqual([steps("record"), steps("combine")], [1, 1], context);
      for (const event of ["run_started", "night_ended", "run_finished"]) assert.equal(log.filter((entry) => entry.event === event).length, 1, `${context}: ${event}`);
      assert.equal(new Set(log.map((entry) => entry.runId)).size, 1, context);
      if (plan) assert.equal(state.load()?.night?.plannedEnd, plan.plannedEnd, context);
      assert.equal(state.load()?.queue[0]?.status, "done", context);
      assert.equal(s.git("rev-list", "--count", "night-base..night/DEMO-1"), "1", context);
      assert.equal(s.git("rev-list", "--count", "night-base..night/combined"), "1", context);
      assert.deepEqual(readdirSync(join(s.stateDir, "children")), [], context);
      assert.equal(existsSync(join(s.stateDir, "checkpoint.json")), false, context);
      assert.deepEqual(readdirSync(s.reports).filter((name) => name.endsWith(".md")).length, 1, context);
      const text = readFileSync(join(s.reports, readdirSync(s.reports).find((name) => name.endsWith(".md"))!), "utf8");
      assert.match(text, /Fixed 1 of 1 issue tonight/, context);
      if (before.length > 0 && !before.some((entry) => entry.event === "night_ended")) assert.match(text, /Killed and resumed/, context);
    }
  };
  await Promise.all(Array.from({ length: Math.max(2, Math.floor(availableParallelism() / 2)) }, worker));
  for (const phase of ["check", "pick", "fix", "inspect", "record", "combine", "wait_started", "night_ended"]) assert.ok(killedAfter.has(phase), `no kill during ${phase}`);
  t.diagnostic(`${total} kill points`);
});

for (const [name, redo, result] of [["redone", fix("src/calc.py", REDONE), "passed"], ["already covered", {}, "covered"]] as const) {
  test(`a rework resumes after SIGKILL at every file change and external command: ${name}`, { timeout: 2_400_000 }, async (t) => {
    /** The first night fixes both issues and leaves one out. The kills hit the second night. */
    const secondNight = async () => {
      const s = setUpProcess(t, { fixer: neighbours(redo, redo), inspector: [PASSED, PASSED, PASSED, PASSED] }, NEIGHBOURS);
      const first = await s.start(undefined, 0, ["--cost-limit", "0.4"]).ended;
      assert.equal(first.code, 0, first.stderr);
      withoutReworks(s.stateDir);
      return { ...s, earlier: s.entries().length, fixed: s.git("rev-parse", "night/A2") };
    };
    const whole = await secondNight();
    assert.equal((await whole.start("after:0").ended).code, 0);
    const total = Number(readFileSync(whole.marker, "utf8"));
    assert.ok(total > 100, `only ${total} points found`);

    const killedAfter = new Set<string>();
    let next = 1;
    const worker = async () => {
      while (next <= total) {
        const point = next++;
        const context = `killed after operation ${point} of ${total}`;
        const s = await secondNight();
        assert.equal((await s.start(`after:${point}`).ended).signal, "SIGKILL", context);
        const before = s.entries().slice(s.earlier);
        if (before.at(-1)?.rework) killedAfter.add(before.at(-1)!.step ?? "");
        if (before.some((entry) => entry.event === "run_finished")) continue; // Only releasing the lock was left.
        const restarted = await s.start().ended;
        assert.equal(restarted.code, 0, `${context}: ${restarted.stderr}`);

        const log = s.entries().slice(s.earlier);
        const steps = (step: string) => log.filter((entry) => entry.step === step && entry.event === "step" && entry.rework).map((entry) => entry.result);
        assert.deepEqual([steps("record"), steps("combine")], [["passed"], ["ok"]], context);
        const state = new StateFile(join(s.stateDir, "night.json")).load()!;
        assert.deepEqual(state.queue.map((item) => [item.status, item.rework?.result]), [["done", undefined], ["done", result]], context);
        assert.deepEqual(state.combined?.fixes, [{ key: "A1" }, { key: "A2", rework: true }], context);
        // The first fix is untouched, and the rework is in night/combined once or not needed.
        assert.equal(s.git("rev-parse", "night/A2"), s.fixed, context);
        assert.equal(s.git("show", "night/combined:src/calc.py"), (result === "passed" ? REDONE : FIXED).trim(), context);
        assert.equal(s.git("rev-list", "--count", "night-base..night/combined"), result === "passed" ? "2" : "1", context);
        // Every agent run of this night counts towards its cost, also one that the kill cut off.
        assert.ok(log.filter((entry) => entry.agent !== null && entry.rework).length >= s.calls().length - 4, context);
        assert.deepEqual(readdirSync(join(s.stateDir, "children")), [], context);
        assert.equal(existsSync(join(s.stateDir, "checkpoint.json")), false, context);
      }
    };
    await Promise.all(Array.from({ length: Math.max(2, Math.floor(availableParallelism() / 2)) }, worker));
    for (const step of ["pick", "fix", "inspect", "record", "combine"]) assert.ok(killedAfter.has(step), `no kill during ${step}`);
    t.diagnostic(`${total} kill points`);
  });
}

for (const [during, scenario, slowness] of [
  ["work", { fixer: [{ ...FIX, slowMs: 60_000 }], inspector: [] }, 0],
  ["waiting", { fixer: [FIX], inspector: [PASSED] }, 200],
] as const) {
  test(`SIGTERM during ${during} ends the night cleanly, with a report`, async (t) => {
    const s = setUpProcess(t, scenario);
    const night = s.start(undefined, slowness);
    // Not "alive", which is also logged while an agent works.
    const ready = () => (during === "work" ? s.calls().length > 0 : s.entries().some((entry) => entry.event === "wait_started"));
    for (const deadline = Date.now() + 30_000; !ready(); await sleep(20)) assert.ok(Date.now() < deadline, "the night did not get there");
    night.child.kill("SIGTERM");
    assert.deepEqual(await night.ended, { code: 0, signal: null, stderr: "" });

    assert.deepEqual(s.entries().slice(-2).map(({ event, result }) => [event, result]), [["night_ended", "stopped"], ["run_finished", "ok"]]);
    assert.deepEqual(s.calls().filter((call) => isAlive(call.pid)), []);
    assert.deepEqual(readdirSync(join(s.stateDir, "children")), []);
    const item = new StateFile(join(s.stateDir, "night.json")).load()?.queue[0];
    assert.deepEqual([item?.status, item?.rejections], [during === "work" ? "in_progress" : "done", 0]);
    assert.match(readFileSync(join(s.reports, readdirSync(s.reports)[0]!), "utf8"), /A person stopped the night early/);
  });
}
