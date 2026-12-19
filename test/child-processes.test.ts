import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { isAlive } from "../demo/demo-target.ts";
import { ChildProcesses, type Launch } from "../src/child-processes.ts";
import { tempDir } from "./helpers.ts";

/** Records a job and returns its launch, then never finishes it, as if Night Shift had been killed. */
function abandon(dir: string, command: readonly [string, ...string[]]): Launch {
  const launches: Launch[] = [];
  void new ChildProcesses(dir).track({ name: "job", issueKey: "A" }, command, (launch) => {
    launches.push(launch);
    return new Promise(() => {});
  });
  return launches[0]!;
}

function spawnGroup(t: TestContext, { command, args }: Launch) {
  const child = spawn(command, args, { detached: true, stdio: "ignore" });
  t.after(() => {
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch {
      // Already gone.
    }
  });
  return child;
}

test("stops a leftover group, including a child that ignores SIGTERM", async (t) => {
  const dir = tempDir(t);
  const children = join(dir, "children");
  const pidFile = join(dir, "pid");
  const stubborn = 'process.on("SIGTERM", () => {}); require("node:fs").writeFileSync(process.argv[1], `${process.pid}\\n`); setInterval(() => {}, 1000)';
  spawnGroup(t, abandon(children, ["/bin/sh", "-c", '"$@" & wait', "sh", process.execPath, "-e", stubborn, pidFile]));
  for (const deadline = Date.now() + 10_000; !(existsSync(pidFile) && readFileSync(pidFile, "utf8").endsWith("\n")); await sleep(20)) {
    assert.ok(Date.now() < deadline, "the job did not start");
  }

  assert.deepEqual(await new ChildProcesses(children).stopLeftovers(), { stopped: ["job"], unproven: [] });

  assert.equal(isAlive(Number(readFileSync(pidFile, "utf8"))), false);
  assert.deepEqual(readdirSync(children), []);
});

test("a child that had not started its command before the restart never starts it", async (t) => {
  const dir = tempDir(t);
  const children = join(dir, "children");
  const proof = join(dir, "started");
  const launch = abandon(children, ["touch", proof]);

  assert.deepEqual(await new ChildProcesses(children).stopLeftovers(), { stopped: [], unproven: [] });
  const [code] = await once(spawnGroup(t, launch), "exit");

  assert.equal(code, 125);
  assert.equal(existsSync(proof), false);
});

test("never stops a process it cannot prove is ours", async (t) => {
  const dir = tempDir(t);
  const stranger = spawnGroup(t, { command: "sleep", args: ["60"] }).pid!;
  const record = (token: string, startedAt: number) => {
    const path = join(dir, `${token}.running`);
    mkdirSync(path);
    writeFileSync(join(path, "job.json"), JSON.stringify({ name: "job", issueKey: "A", createdAt: startedAt }));
    writeFileSync(join(path, "process"), `${stranger} ${Math.floor(startedAt / 1000)}\n`);
  };

  // Another start time and another command: the pid was reused, so our process is gone.
  record("reused", Date.now() - 3_600_000);
  assert.deepEqual(await new ChildProcesses(dir).stopLeftovers(), { stopped: [], unproven: [] });
  assert.deepEqual(readdirSync(dir), []);

  // Only one of the two matches: refuse to guess, say so, and keep the record.
  record("unclear", Date.now());
  const { stopped, unproven } = await new ChildProcesses(dir).stopLeftovers();
  assert.deepEqual([stopped, unproven.map((one) => one.issueKey)], [[], ["A"]]);
  assert.match(unproven[0]?.message ?? "", /cannot be proved/);
  assert.deepEqual(readdirSync(dir), ["unclear.running"]);
  assert.equal(isAlive(stranger), true);
});
