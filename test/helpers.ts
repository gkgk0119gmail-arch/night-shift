import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { Issue } from "../src/issue-queue.ts";

export function issue(key: string): Issue {
  return { key, rule: "typescript:S1481", severity: "MINOR", component: "demo:src/a.ts", message: "Unused variable", line: 3 };
}

export function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "night-shift-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
