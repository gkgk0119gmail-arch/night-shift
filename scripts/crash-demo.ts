// Pulls the plug on Night Shift during a fix and shows it recover. Uses a temporary repository and a
// fake tirion: no model, and nothing outside the temporary folder is touched.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createDemo, FIXED, isAlive, PASSED } from "../demo/demo-target.ts";
import { readNightLog } from "../src/night-log.ts";

const paint = (code: number) => (text: string) => (process.stdout.isTTY ? `\x1b[${code}m${text}\x1b[0m` : text);
const bold = paint(1);
const dim = paint(2);
const red = paint(31);
const green = paint(32);
const title = (text: string) => console.log(`\n${bold(text)}`);
const say = (text: string) => console.log(`  ${text}`);

const dir = mkdtempSync(join(tmpdir(), "night-shift-crash-demo-"));
const started: number[] = [];
try {
  const fix = { files: { "src/calc.py": FIXED } };
  const demo = createDemo(dir, { fixer: [{ ...fix, slowMs: 60_000 }, { ...fix, slowMs: 1_500 }], inspector: [{ ...PASSED, slowMs: 500 }] });
  const main = demo.git("rev-parse", "main");
  const start = () => {
    const child = spawn(process.execPath, demo.nightShift, { stdio: ["ignore", "ignore", "inherit"] });
    if (child.pid) started.push(child.pid);
    return { child, exited: once(child, "exit") };
  };
  const halfEdits = () => readFileSync(join(`${demo.repo}-worktrees`, "DEMO-1", "src/calc.py"), "utf8").split("half-finished").length - 1;

  title("1. Night Shift starts on issue DEMO-1");
  const first = start();
  say(`Night Shift is running (pid ${first.child.pid})`);
  const deadline = Date.now() + 30_000;
  while (demo.calls().length === 0) {
    if (Date.now() > deadline || first.child.exitCode !== null) throw new Error("The Fixer did not start");
    await sleep(50);
  }
  const orphan = demo.calls()[0]!.pid;
  started.push(orphan);
  say(`The Fixer is editing the worktree (pid ${orphan})`);
  await sleep(2_000);

  title("2. Pull the plug: SIGKILL during fix");
  first.child.kill("SIGKILL");
  await first.exited;
  say(red(`Night Shift ${first.child.pid} is dead`));
  const before = halfEdits();
  await sleep(1_500);
  const after = halfEdits();
  const orphanKeptEditing = isAlive(orphan) && after > before;
  say(`Its Fixer ${orphan} is now an orphan and still editing: ${before} -> ${after} half-finished lines`);

  title("3. Restart with the same command");
  const second = start();
  say(`Night Shift is running (pid ${second.child.pid})`);
  const [exitCode] = await second.exited;
  say(`Finished with exit code ${exitCode}`);

  title("4. The log");
  const { entries } = readNightLog(demo.logPath);
  for (const { time, event, step, result, message } of entries) {
    const label = event === "step" ? `  ${step}` : event;
    const details = (message ?? "").replace(/\b([0-9a-f]{7})[0-9a-f]{33}\b/g, "$1");
    const line = `${label.padEnd(16)} ${(result ?? "").padEnd(7)} ${details}`;
    say(`${dim(time.slice(11, 19))}  ${event === "run_interrupted" ? red(line) : event === "run_resumed" ? green(line) : line}`);
  }

  title("5. Verdict");
  const steps = (step: string) => entries.filter((entry) => entry.event === "step" && entry.step === step);
  const resumedAt = entries.find((entry) => entry.event === "run_resumed")?.step;
  const checks: [string, boolean][] = [
    ["The orphan was still editing after the kill", orphanKeptEditing],
    ["The restart stopped the orphan", !isAlive(orphan)],
    ["The finished step (pick) did not run again", steps("pick").length === 1],
    ["The run continued from fix under the same run id", resumedAt === "fix" && new Set(entries.map((entry) => entry.runId)).size === 1],
    ["There is exactly one fix commit", demo.git("rev-list", "--count", "night-base..night/DEMO-1") === "1"],
    ["The commit has no half-finished edits", demo.git("show", "night/DEMO-1:src/calc.py") === FIXED.trim()],
    ["The issue was recorded once, as passed", steps("record").map((entry) => entry.result).join() === "passed"],
    ["main was not touched", demo.git("rev-parse", "main") === main],
  ];
  for (const [text, ok] of checks) say(`${ok ? green("PASS") : red("FAIL")}  ${text}`);
  const recovered = exitCode === 0 && checks.every(([, ok]) => ok);
  console.log(`\n${bold(recovered ? green("RECOVERED: the crash cost one unfinished step, nothing else.") : red("NOT RECOVERED"))}\n`);
  if (!recovered) process.exitCode = 1;
} finally {
  // If the demo itself failed, leave nothing running.
  for (const pid of started) if (isAlive(pid)) process.kill(pid, "SIGKILL");
  rmSync(dir, { recursive: true, force: true });
}
