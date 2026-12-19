// Processes one fake issue in a temporary repository with a fake tirion, then prints the log.
// It calls no model and does not touch the real target, logs/ or state/.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDemo, demoIssue, FIXED, PASSED } from "../demo/demo-target.ts";
import { runNight } from "../src/run-night.ts";

const dir = mkdtempSync(join(tmpdir(), "night-shift-dry-run-"));
try {
  const { configPath, stateDir, logPath, tirion } = createDemo(dir, { fixer: [{ files: { "src/calc.py": FIXED } }], inspector: [PASSED] });
  const item = await runNight({ configPath, stateDir, logPath, issues: [demoIssue()], agents: { command: tirion } });
  process.stdout.write(readFileSync(logPath, "utf8"));
  if (item?.status !== "done") process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
