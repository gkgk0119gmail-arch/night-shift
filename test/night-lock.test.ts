import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { tempDir } from "./helpers.ts";

test("hides only the SQLite warning", (t) => {
  const module = fileURLToPath(new URL("../src/night-lock.ts", import.meta.url));
  const script = `
    const { takeNightLock } = await import(${JSON.stringify(module)});
    takeNightLock(${JSON.stringify(join(tempDir(t), "lock"))})();
    process.emitWarning("another feature", "ExperimentalWarning");
  `;
  const { status, stderr } = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });

  assert.equal(status, 0, stderr);
  assert.match(stderr, /ExperimentalWarning: another feature/);
  assert.doesNotMatch(stderr, /SQLite/);
});
