import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createDemo, demoIssue, FIXED, PASSED, type Scenario } from "../demo/demo-target.ts";
import { CheckpointFile } from "../src/checkpoint-file.ts";
import { ChildProcesses } from "../src/child-processes.ts";
import { IssueQueue, type Issue } from "../src/issue-queue.ts";
import { processNextIssue, runAttempt, type Night } from "../src/issue-workflow.ts";
import { NightLog, readNightLog } from "../src/night-log.ts";
import { StateFile } from "../src/state-file.ts";
import { loadTargetConfig } from "../src/target-config.ts";
import { TargetRepo } from "../src/target-repo.ts";
import { TirionAgents } from "../src/tirion-agents.ts";
import { tempDir } from "./helpers.ts";

const FIX = { files: { "src/calc.py": FIXED } };
const REJECTED = { text: '{"verdict": "rejected", "reason": "Rename it instead."}' };

function setUp(t: TestContext, scenario: Scenario, issue: Issue = demoIssue()) {
  const dir = tempDir(t);
  const demo = createDemo(dir, scenario);
  // A remote that would show any push.
  const remote = join(dir, "remote.git");
  demo.git("init", "--quiet", "--bare", remote);
  demo.git("remote", "add", "origin", remote);
  const main = demo.git("rev-parse", "main");

  const config = loadTargetConfig(demo.configPath);
  const children = new ChildProcesses(join(dir, "children"));
  const checkpoint = new CheckpointFile(join(dir, "checkpoint.json"), "run-1");
  const agents = new TirionAgents(children, { command: demo.tirion, timeoutSeconds: 30 });
  t.after(() => agents.dispose());
  const state = new StateFile(join(dir, "state.json"));
  const log = new NightLog(join(dir, "night.jsonl"), "run-1");
  /** A process start: the queue comes from the state file when there is one. */
  const start = (): Night => {
    const queue = new IssueQueue(state.load()?.queue);
    queue.add([issue]);
    const save = () => state.save({ version: 1, runId: "run-1", startedAt: "2026-12-22T13:00:00.000Z", queue: queue.items() });
    return { config, repo: new TargetRepo(config.path, config.baseBranch), agents, children, checkpoint, queue, log, save };
  };
  return {
    ...demo,
    main,
    state,
    start,
    roles: () => demo.calls().map((call) => call.role),
    entries: () => readNightLog(log.path).entries,
    assertMainUntouched: () => {
      assert.equal(demo.git("rev-parse", "main"), main);
      assert.equal(demo.git("symbolic-ref", "HEAD"), "refs/heads/main");
      assert.equal(demo.git("status", "--porcelain"), "");
      assert.equal(demo.git("ls-remote", "origin"), "");
    },
  };
}

test("fixes one issue on its own branch and records every step", async (t) => {
  const s = setUp(t, { fixer: [FIX], inspector: [PASSED] });

  assert.equal((await processNextIssue(s.start()))?.status, "done");

  assert.equal(s.git("rev-parse", "night/DEMO-1^"), s.main);
  assert.equal(s.git("diff", "--name-only", "main", "night/DEMO-1"), "src/calc.py");
  s.assertMainUntouched();
  assert.equal(s.state.load()?.queue[0]?.status, "done");
  assert.deepEqual(
    s.entries().map(({ step, agent, result, costUsd }) => [step, agent, result, costUsd]),
    [
      ["pick", null, "ok", null],
      ["fix", "fixer", "ok", 0.12],
      ["inspect", "inspector", "passed", 0.12],
      ["record", null, "passed", null],
    ],
  );
  assert.equal(await processNextIssue(s.start()), undefined);
});

test("runs both agents in the worktree with limited tools and without API keys", async (t) => {
  process.env["ANTHROPIC_API_KEY"] = "not-a-real-key";
  t.after(() => delete process.env["ANTHROPIC_API_KEY"]);
  const s = setUp(t, { fixer: [FIX], inspector: [PASSED] });
  await processNextIssue(s.start());

  const worktree = join(realpathSync(`${s.repo}-worktrees`), "DEMO-1");
  const calls = s.calls();
  assert.deepEqual(calls.map(({ options }) => [options["--mode"], options["--access"]]), [
    [["build"], ["workspace"]],
    [["ask"], ["manual"]],
  ]);
  assert.deepEqual(calls[1]?.options["--allow-tool"], ["read_slice", "grep", "glob"]);
  for (const { options, cwd, env } of calls) {
    assert.deepEqual(options["--cd"], [worktree]);
    assert.equal(cwd, worktree);
    assert.deepEqual(options["--timeout"], ["30"]);
    assert.deepEqual(options["--format"], ["result-json"]);
    assert.deepEqual(options["--prompt-permission-mode"], ["fail-on-ask"]);
    assert.deepEqual(options["--deny-tool"], ["shell"]);
    assert.equal(env.includes("ANTHROPIC_API_KEY"), false);
    assert.equal(env.includes("USER"), process.env["USER"] !== undefined);
  }
  assert.match(calls[1]?.prompt ?? "", /-    unused = 0/);
});

test("reuses an existing fix commit instead of creating another", async (t) => {
  const s = setUp(t, { fixer: [FIX], inspector: [PASSED, PASSED] });
  await processNextIssue(s.start());
  const commit = s.git("rev-parse", "night/DEMO-1");

  // As if the process died before the result was saved.
  const saved = s.state.load()!;
  s.state.save({ ...saved, queue: saved.queue.map((item) => ({ ...item, status: "in_progress" })) });
  assert.equal((await processNextIssue(s.start()))?.status, "done");

  assert.equal(s.git("rev-parse", "night/DEMO-1"), commit);
  assert.deepEqual(s.roles(), ["fixer", "inspector", "inspector"]);
});

test("discards half-finished edits from an interrupted fix", async (t) => {
  const s = setUp(t, { fixer: [FIX], inspector: [PASSED] });
  const night = s.start();
  const worktree = night.repo.openWorktree("DEMO-1");
  writeFileSync(join(worktree, "README.md"), "half-finished");
  writeFileSync(join(worktree, "stray.txt"), "half-finished");

  assert.equal((await processNextIssue(night))?.status, "done");
  assert.equal(s.git("diff", "--name-only", "main", "night/DEMO-1"), "src/calc.py");
});

test("retries once with the reason and leaves a single fix commit", async (t) => {
  const second = "def add(a, b):\n    # sum\n    return a + b\n";
  const s = setUp(t, { fixer: [FIX, { files: { "src/calc.py": second } }], inspector: [REJECTED, PASSED] });
  const night = s.start();

  assert.equal((await runAttempt(night))?.status, "pending");
  assert.equal((await runAttempt(night))?.status, "done");

  assert.match(s.calls()[2]?.prompt ?? "", /Rename it instead\./);
  assert.equal(s.git("rev-list", "--count", "main..night/DEMO-1"), "1");
  assert.equal(s.git("show", "night/DEMO-1:src/calc.py"), second.trim());
  s.assertMainUntouched();
});

test("hands an issue to a person after a second rejection", async (t) => {
  const s = setUp(t, { fixer: [FIX, FIX], inspector: [REJECTED, REJECTED] });

  const item = await processNextIssue(s.start());

  assert.equal(item?.status, "needs_human");
  assert.equal(item?.lastRejectionReason, "Rename it instead.");
  assert.equal(s.entries().at(-1)?.result, "needs_human");
});

for (const [name, files, reason] of [
  ["the tests fail", { "src/calc.py": "def add(a, b):\n    return 0\n" }, /Tests failed with exit code 1[\s\S]*add is broken/],
  ["an out-of-scope file changed", { "src/calc.py": FIXED, "check.mjs": "" }, /check\.mjs is a test/],
  ["a new file is out of scope", { "src/calc.py": FIXED, "notes.txt": "x" }, /notes\.txt is not a Python source file/],
  ["a new file has no tests", { "src/calc.py": FIXED, "src/extra.py": "x = 1\n" }, /src\/extra\.py has no tests/],
  ["the fix only suppresses the issue", { "src/calc.py": "def add(a, b):\n    unused = 0  # NOSONAR\n    return a + b\n" }, /suppresses a check .*NOSONAR/],
  ["the fix adds an excluded import", { "src/calc.py": `import omni\n${FIXED}` }, /src\/calc\.py imports omni/],
] as const) {
  test(`rejects without asking the Inspector when ${name}`, async (t) => {
    const s = setUp(t, { fixer: [{ files }], inspector: [] });
    const item = await runAttempt(s.start());

    assert.equal(item?.status, "pending");
    assert.match(item?.lastRejectionReason ?? "", reason);
    assert.deepEqual(s.roles(), ["fixer"]);
  });
}

for (const [name, reply, reason] of [
  ["answers in prose", { text: "Looks good, passed!" }, /no valid verdict/],
  ["does not complete", { ...PASSED, failure: "cancelled" }, /Inspector did not complete \(cancelled\)/],
  ["changes a file", { ...PASSED, files: { "src/calc.py": "x" } }, /Inspector changed files/],
] as const) {
  test(`never passes a fix when the Inspector ${name}`, async (t) => {
    const s = setUp(t, { fixer: [FIX], inspector: [reply] });
    const item = await runAttempt(s.start());

    assert.equal(item?.status, "pending");
    assert.match(item?.lastRejectionReason ?? "", reason);
    assert.equal(s.entries().find((entry) => entry.step === "inspect")?.result, "error");
  });
}

for (const [name, reply, reason] of [
  ["does not complete", { ...FIX, failure: "permission_fail" }, /Fixer did not complete \(permission_fail\)/],
  ["changes nothing", {}, /changed nothing/],
] as const) {
  test(`makes no commit when the Fixer ${name}`, async (t) => {
    const s = setUp(t, { fixer: [reply], inspector: [] });
    const item = await runAttempt(s.start());

    assert.match(item?.lastRejectionReason ?? "", reason);
    assert.equal(s.git("rev-parse", "night/DEMO-1"), s.main);
    assert.equal(s.entries().find((entry) => entry.step === "fix")?.costUsd, 0.12);
  });
}

for (const [path, reason] of [
  ["src/robot.py", /imports omni/],
  ["README.md", /not a Python source file/],
  ["src/gone.py", /has no tests/],
] as const) {
  test(`hands an issue in ${path} to a person without running an agent`, async (t) => {
    const s = setUp(t, { fixer: [], inspector: [] }, demoIssue("DEMO-1", path));
    const item = await processNextIssue(s.start());

    assert.equal(item?.status, "needs_human");
    assert.match(item?.lastRejectionReason ?? "", reason);
    assert.deepEqual(s.calls(), []);
    assert.equal(s.git("branch", "--list", "night/*"), "");
  });
}

test("does not touch a night branch that holds someone else's commits", async (t) => {
  const s = setUp(t, { fixer: [], inspector: [] });
  const tree = s.git("rev-parse", "main^{tree}");
  const commit = s.git("-c", "user.name=P", "-c", "user.email=p@localhost", "commit-tree", tree, "-p", "main", "-m", "By hand");
  s.git("branch", "night/DEMO-1", commit);

  const item = await processNextIssue(s.start());

  assert.equal(item?.status, "needs_human");
  assert.equal(s.git("rev-parse", "night/DEMO-1"), commit);
  assert.deepEqual(s.calls(), []);
});

test("hands an issue key that cannot name a branch to a person", async (t) => {
  const s = setUp(t, { fixer: [], inspector: [] }, demoIssue("../main"));
  assert.equal((await processNextIssue(s.start()))?.status, "needs_human");
});

test("refuses a target folder that is only inside another repository", (t) => {
  const s = setUp(t, { fixer: [], inspector: [] });
  assert.throws(() => new TargetRepo(join(s.repo, "src"), "night-base"), /not the root of a git repository/);
});

test("starts fixes from the base branch and leaves it and main alone", async (t) => {
  const s = setUp(t, { fixer: [FIX], inspector: [PASSED] });
  // A commit that only night-base has, such as the target's new tests.
  const tree = s.git("rev-parse", "main^{tree}");
  const base = s.git("-c", "user.name=P", "-c", "user.email=p@localhost", "commit-tree", tree, "-p", "main", "-m", "Add tests");
  s.git("branch", "night-base", base);

  assert.equal((await processNextIssue(s.start()))?.status, "done");

  assert.equal(s.git("rev-parse", "night/DEMO-1^"), base);
  assert.equal(s.git("rev-parse", "night-base"), base);
  s.assertMainUntouched();
});

test("repeats only the failed step after an unexpected failure", async (t) => {
  const s = setUp(t, { fixer: [FIX], inspector: [PASSED] });
  const night = s.start();
  const save = () => {
    if (night.queue.get("DEMO-1")?.status === "done") throw new Error("disk full");
    night.save();
  };
  await assert.rejects(processNextIssue({ ...night, save }), /Workflow failed at record: .*disk full/);

  assert.equal((await processNextIssue(s.start()))?.status, "done");

  assert.deepEqual(s.entries().map((entry) => entry.step), ["pick", "fix", "inspect", "record"]);
  assert.deepEqual(s.roles(), ["fixer", "inspector"]);
});

test("the dry run prints the log of one passed issue", () => {
  const script = fileURLToPath(new URL("../scripts/dry-run.ts", import.meta.url));
  const lines = execFileSync(process.execPath, [script], { encoding: "utf8" }).trim().split("\n").map((line) => JSON.parse(line));

  assert.deepEqual(lines.map((line) => line.step ?? line.event), ["run_started", "pick", "fix", "inspect", "record", "run_finished"]);
  assert.equal(lines.at(-1).result, "ok");
});
