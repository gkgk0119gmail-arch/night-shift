import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { scopeProblem } from "../src/scope.ts";
import { addedSuppressions } from "../src/suppression.ts";
import { loadTargetConfig } from "../src/target-config.ts";
import { fencedBody, parseVerdict } from "../src/tirion-agents.ts";
import { tempDir } from "./helpers.ts";

const projectConfig = fileURLToPath(new URL("../night-shift.config.json", import.meta.url));

test("the project config loads and protects the target's tests", () => {
  const config = loadTargetConfig(projectConfig);

  assert.equal(config.path, resolve(projectConfig, "../targets/3dog"));
  assert.equal(config.baseBranch, "night-base");
  assert.ok(isAbsolute(config.testCommand[0]));
  assert.ok(Object.keys(config.tests).length > 0);
  const problem = (path: string) => scopeProblem(config, path, () => [""]);
  for (const [path, testFile] of Object.entries(config.tests)) {
    assert.equal(problem(path), undefined);
    assert.equal(problem(testFile), `${testFile} is a test`);
  }
  for (const path of [...Object.keys(config.outOfScope), "tests/conftest.py", "new.py", "constructor", "toString.py", "README.md"]) {
    assert.notEqual(problem(path), undefined, path);
  }
});

test("a file without a working test is never in scope", () => {
  const scope = { tests: { "a.py": "test_a.py" }, outOfScope: { "b.py": "needs a GPU" }, excludedImports: [] };
  const problem = (path: string, files: Record<string, string>) => scopeProblem(scope, path, (file) => [files[file]]);

  assert.equal(problem("a.py", { "a.py": "", "test_a.py": "" }), undefined);
  assert.equal(problem("a.py", { "a.py": "" }), "a.py has no tests: test_a.py does not exist");
  assert.equal(problem("a.py", { "test_a.py": "" }), "a.py does not exist");
  assert.equal(problem("b.py", { "b.py": "" }), "b.py cannot be tested: needs a GPU");
  assert.equal(problem("c.py", { "c.py": "" }), "c.py has no tests");
});

test("finds added suppressions but leaves existing ones alone", () => {
  const before = "import a  # noqa: E402\nx = 1\n";
  assert.deepEqual(addedSuppressions(before, "y = 2\nimport a  # noqa: E402\n"), []);
  assert.deepEqual(addedSuppressions(before, "x = 1\n"), []);
  for (const marker of [
    "NOSONAR", "nosonar(S1656)", "noqa", "noqa: E402", "flake8: noqa", "ruff: noqa", "type: ignore", "type:ignore[misc]",
    "pyright: ignore", "pyright: basic", "mypy: ignore-errors", "pylint: disable=all", "nosec B614", "pragma: no cover",
  ]) {
    assert.equal(addedSuppressions(before, `${before}z = 3  # ${marker}\n`).length, 1, marker);
  }
  assert.equal(addedSuppressions(before, "import a  # noqa\nx = 1\n").length, 1, "a wider suppression");
});

test("finds excluded imports in every import form", () => {
  const scope = { tests: { "a.py": "test_a.py" }, outOfScope: {}, excludedImports: ["omni", "warp"] };
  const excluded = [
    "import omni",
    "import os, omni.usd as usd",
    "import warp as wp  # fast",
    "from omni.isaac import core",
    "def f():\n    from warp import array",
    "try: import warp\nexcept ImportError: pass",
    "import os; import omni",
  ];
  for (const source of excluded) assert.match(scopeProblem(scope, "a.py", () => [source]) ?? "", /imports (omni|warp)/, source);
  for (const source of ["import omnibus", "from .omni import x", "import my.warp", "# import omni", "warp = 1"]) {
    assert.equal(scopeProblem(scope, "a.py", () => [source]), undefined, source);
  }
});

test("refuses a config that is missing or misuses a field", (t) => {
  const path = join(tempDir(t), "config.json");
  const valid = { sonarProject: "org_x", path: "x", testCommand: ["true"], tests: {}, excludedImports: [] };
  writeFileSync(path, JSON.stringify(valid));
  assert.deepEqual(loadTargetConfig(path).testCommand, ["true"]);
  assert.equal(loadTargetConfig(path).baseBranch, "night-base");

  for (const change of [{ sonarProject: "" }, { path: "" }, { baseBranch: "night/x" }, { baseBranch: "--force" }, { testCommand: [] }, { testCommand: "pytest" }, { tests: undefined }, { tests: [] }, { tests: { "a.py": "" } }, { outOfScope: { "a.py": 1 } }, { excludedImports: undefined }]) {
    writeFileSync(path, JSON.stringify({ ...valid, ...change }));
    assert.throws(() => loadTargetConfig(path), /^Error: The config: /, JSON.stringify(change));
  }
});

test("accepts only a complete JSON verdict", () => {
  const verdict = { verdict: "rejected", reason: "Still there." };
  assert.deepEqual(parseVerdict(JSON.stringify(verdict)), verdict);
  assert.deepEqual(parseVerdict(`\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\``), verdict);

  for (const text of ["", "passed", "null", "[]", '{"verdict":"passed"}', '{"verdict":"passed","reason":" "}', '{"verdict":"PASS","reason":"x"}', 'ok {"verdict":"passed","reason":"x"}']) {
    assert.equal(parseVerdict(text), undefined, text);
  }
});

test("reads the body of a code block as the old regular expression did", () => {
  const fence = "```";
  assert.equal(fencedBody(`${fence}json\n{"a":1}\n${fence}`), '{"a":1}');
  assert.equal(fencedBody(`${fence}\n{"a":1}\n${fence}`), '{"a":1}');
  assert.equal(fencedBody(`${fence}json  \n\n{"a":1}\nb\n${fence}`), '{"a":1}\nb');
  assert.equal(fencedBody(`${fence}json\n\n${fence}`), "");
  for (const text of [`${fence}\n${fence}`, `${fence}json {}\n${fence}`, `${fence}jsonx\n{}\n${fence}`, `${fence}\n{}${fence}`, "{}", `x${fence}\n{}\n${fence}`]) {
    assert.equal(fencedBody(text), undefined, text);
  }
  // Many blank lines and no closing fence used to make the regular expression slow. Now it is one pass.
  const started = performance.now();
  assert.equal(fencedBody(`${fence}${"\n".repeat(100_000)}x`), undefined);
  assert.equal(fencedBody(`${fence}\n${"\n".repeat(100_000)}\n${fence}`), "");
  assert.ok(performance.now() - started < 1_000);
});
