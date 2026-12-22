import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parsePsLine } from "../src/child-processes.ts";
import { cliPath } from "../src/cli-path.ts";
import { programPath, PROGRAM_DIRS } from "../src/programs.ts";
import { tempDir } from "./helpers.ts";

test("a path from the command line must stay in the working or the temporary folder", (t) => {
  assert.equal(cliPath("log", "logs/night.jsonl"), resolve("logs/night.jsonl"));
  assert.equal(cliPath("state-dir", "."), process.cwd());
  assert.equal(cliPath("state-dir", "gate/state"), resolve("gate/state"));
  const dir = tempDir(t);
  assert.equal(cliPath("reports", join(dir, "reports")), join(dir, "reports"));
  assert.equal(cliPath("reports", join(realpathSync(tmpdir()), "x")), join(realpathSync(tmpdir()), "x"));

  const refused = /^Error: --log must be a path inside the working folder or the temporary folder$/;
  for (const path of ["../outside.jsonl", "/etc/passwd", "logs/../../outside", `${process.cwd()}shop/x`, "/"]) {
    assert.throws(() => cliPath("log", path), refused, path);
  }
});

test("the scripts refuse a path outside, and say so without echoing it", (t) => {
  const script = fileURLToPath(new URL("../scripts/log.ts", import.meta.url));
  const run = (path: string) => execFileSync(process.execPath, [script, "--log", path], { encoding: "utf8", stdio: "pipe" });
  assert.throws(() => run("../../secret.jsonl"), (error: { stderr: string }) => error.stderr === "log: --log must be a path inside the working folder or the temporary folder\n");
  assert.throws(() => run(join(tempDir(t), "none.jsonl")), (error: { stderr: string }) => /There is no log/.test(error.stderr));
});

test("system programs come from fixed folders, not from PATH", (t) => {
  const git = programPath("git");
  assert.ok(PROGRAM_DIRS.some((dir) => git === `${dir}/git`), git);
  assert.match(execFileSync(git, ["--version"], { encoding: "utf8", env: { PATH: "" } }), /^git version /);
  const dir = tempDir(t);
  assert.throws(() => programPath("git", [dir]), new RegExp(`^Error: git was not found in ${dir}$`));
});

test("reads a line of ps without a regular expression that can backtrack", () => {
  const now = 1_000_000_000;
  assert.deepEqual(parsePsLine("  412   410 S+   1-02:03:04 node  scripts/night.ts --log x", now), {
    pid: 412,
    group: 410,
    startedAt: now - (((1 * 24 + 2) * 60 + 3) * 60 + 4) * 1000,
    command: "node  scripts/night.ts --log x",
  });
  assert.deepEqual(parsePsLine("7 7 Ss 03:04 sh -c a", now), { pid: 7, group: 7, startedAt: now - 184_000, command: "sh -c a" });
  assert.equal(parsePsLine("7 7 Ss 12:03:04 ", now)?.command, "");
  for (const line of ["", "   ", "7 7 Z 00:01 zombie", "7 7 Ss 00:01", "x 7 S 00:01 a", "7 7 S 1:2:3:4 a", "7 7 S 00:0a a"]) {
    assert.equal(parsePsLine(line, now), undefined, line);
  }
  const started = performance.now();
  assert.equal(parsePsLine(`1 1 S ${" ".repeat(100_000)}`, now), undefined);
  assert.ok(performance.now() - started < 1_000);
});
