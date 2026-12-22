import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Issue } from "../src/issue-queue.ts";
import { programPath } from "../src/programs.ts";

export interface FakeReply {
  /** Files the fake agent writes, by path in its working folder. */
  readonly files?: Record<string, string>;
  readonly text?: string;
  /** An `exit_classification` other than success. */
  readonly failure?: string;
  /** The error text of a run that never reached a model. */
  readonly error?: string;
  /** Part of this run's cost stays unknown. */
  readonly unpriced?: boolean;
  /** How long the fake agent works before it replies. */
  readonly slowMs?: number;
}

export interface Scenario {
  readonly fixer: readonly FakeReply[];
  readonly inspector: readonly FakeReply[];
}

export interface FakeCall {
  readonly pid: number;
  readonly role: "fixer" | "inspector";
  readonly options: Record<string, string[]>;
  readonly cwd: string;
  readonly prompt: string;
  readonly env: string[];
}

export interface Demo {
  readonly repo: string;
  readonly configPath: string;
  readonly tirion: string;
  readonly stateDir: string;
  readonly logPath: string;
  /** Arguments for node that run Night Shift on this demo's one issue. */
  readonly nightShift: readonly string[];
  git(...args: string[]): string;
  calls(): FakeCall[];
}

export const FIXED = "def add(a, b):\n    return a + b\n";
export const PASSED: FakeReply = { text: '{"verdict": "passed", "reason": "The unused variable is gone."}' };

export function demoIssue(key = "DEMO-1", path = "src/calc.py"): Issue {
  return { key, rule: "python:S1481", severity: "MINOR", component: `demo:${path}`, message: 'Remove the unused local variable "unused".', line: 2 };
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Creates a tiny git repository, its config file and a fake tirion executable inside `dir`. */
export function createDemo(dir: string, scenario: Scenario): Demo {
  const repo = join(dir, "target");
  const git = (...args: string[]) => execFileSync(programPath("git"), args, { cwd: repo, encoding: "utf8" }).trim();
  const files = {
    "src/calc.py": "def add(a, b):\n    unused = 0\n    return a + b\n",
    "src/text.py": "def up(s):\n    unused = 0\n    return s.upper()\n",
    "src/area.py": "def area(r):\n    unused = 0\n    return 3 * r * r\n",
    "src/robot.py": "import os, omni.usd as usd\n\nunused = 0\n",
    "README.md": "# Demo target\n",
    "check.mjs": [
      'import { readFileSync } from "node:fs";',
      'if (!readFileSync("src/calc.py", "utf8").includes("return a + b")) throw new Error("add is broken");',
      '// Two fixes can be fine alone and still break the tests together.',
      'const clashing = ["src/text.py", "src/area.py"].filter((path) => readFileSync(path, "utf8").includes("clash"));',
      'if (clashing.length === 2) throw new Error("text and area clash");',
      "",
    ].join("\n"),
  };
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), contents);
  }
  git("init", "--quiet", "--initial-branch=main");
  git("add", "--all");
  git("-c", "user.name=Demo", "-c", "user.email=demo@localhost", "-c", "commit.gpgSign=false", "commit", "--quiet", "-m", "Initial");

  const configPath = join(dir, "config.json");
  const tests = { "src/calc.py": "check.mjs", "src/text.py": "check.mjs", "src/area.py": "check.mjs" };
  const config = { sonarProject: "demo", path: "target", testCommand: [process.execPath, "check.mjs"], tests, excludedImports: ["omni"] };
  writeFileSync(configPath, JSON.stringify(config));

  const bin = join(dir, "bin");
  mkdirSync(bin);
  const tirion = join(bin, "tirion.mjs");
  copyFileSync(fileURLToPath(new URL("./fake-tirion.mjs", import.meta.url)), tirion);
  chmodSync(tirion, 0o755);
  writeFileSync(join(bin, "scenario.json"), JSON.stringify(scenario));

  const callsPath = join(bin, "calls.jsonl");
  const calls = () =>
    existsSync(callsPath) ? readFileSync(callsPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as FakeCall) : [];

  const issuesPath = join(dir, "issues.json");
  writeFileSync(issuesPath, JSON.stringify({ inScope: [demoIssue()] }));
  const stateDir = join(dir, "state");
  const logPath = join(dir, "night.jsonl");
  const nightShift = [
    fileURLToPath(new URL("../scripts/night-shift.ts", import.meta.url)),
    ...["--config", configPath, "--issues", issuesPath, "--state-dir", stateDir, "--log", logPath, "--tirion", tirion],
  ];
  return { repo, configPath, tirion, stateDir, logPath, nightShift, git, calls };
}
