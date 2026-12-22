import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export interface TargetConfig {
  /** The target's project key on SonarQube Cloud. */
  readonly sonarProject: string;
  /** Send fixes through pull requests to this GitHub repository, as `owner/name`. They merge only past SonarQube Cloud's quality gate. */
  readonly gate?: { readonly repository: string };
  /** Absolute path of the target repository's main checkout. */
  readonly path: string;
  /** The same path as the config file has it, for commands shown to a person. */
  readonly folder: string;
  /** Branch that fixes start from. Created from the target's main when missing. */
  readonly baseBranch: string;
  /** Program and arguments, run without a shell at the root of the worktree. */
  readonly testCommand: readonly [string, ...string[]];
  /** The only files an agent may change, each with the test file that pins its behavior. */
  readonly tests: Readonly<Record<string, string>>;
  /** Files that cannot be tested here, each with the reason. */
  readonly outOfScope: Readonly<Record<string, string>>;
  /** Top-level Python modules whose users cannot be verified without the simulator. */
  readonly excludedImports: readonly string[];
}

/**
 * Reads the config. Its errors do not repeat the file's path, which comes from the command line, so that it cannot
 * reach the log. A relative `path`, or a test program with a slash in it, starts from the config file's folder. */
export function loadTargetConfig(filePath: string): TargetConfig {
  const value = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown> | null;
  const { sonarProject, path, baseBranch = "night-base", testCommand, tests, outOfScope = {}, excludedImports } = value ?? {};
  if (typeof sonarProject !== "string" || sonarProject === "") throw new Error(`The config: sonarProject must be a non-empty string`);
  if (typeof path !== "string" || path === "") throw new Error(`The config: path must be a non-empty string`);
  if (typeof baseBranch !== "string" || !/^\w[\w./-]*$/.test(baseBranch) || /^night(\/|$)/.test(baseBranch)) {
    throw new Error(`The config: baseBranch must be a branch name outside night/, which holds the fixes`);
  }
  const gate = value?.["gate"] === undefined ? undefined : parseGate(value["gate"]);
  if (gate && value?.["baseBranch"] !== undefined) throw new Error(`The config: with a gate, every fix starts from main on GitHub, so baseBranch must be left out`);
  const [program, ...args] = strings("testCommand", testCommand);
  if (!program) throw new Error(`The config: testCommand must name a program`);
  const start = dirname(filePath);
  return {
    sonarProject,
    ...(gate ? { gate } : {}),
    path: resolve(start, path),
    folder: path,
    baseBranch,
    testCommand: [program.includes("/") ? resolve(start, program) : program, ...args],
    tests: stringMap("tests", tests),
    outOfScope: stringMap("outOfScope", outOfScope),
    excludedImports: strings("excludedImports", excludedImports),
  };
}

function parseGate(value: unknown): { repository: string } {
  const { repository } = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  if (typeof repository !== "string" || !/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_-][\w.-]*$/.test(repository)) {
    throw new Error(`The config: gate.repository must be a GitHub repository, as owner/name`);
  }
  // The original project. Night Shift works only on its practice copy.
  if (/\/3DOG_Go2-exploration(?:\.git)?$/i.test(repository)) throw new Error(`The config: Night Shift never writes to ${repository}`);
  return { repository };
}

function stringMap(name: string, value: unknown): Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`The config: ${name} must be an object`);
  strings(name, Object.values(value));
  return value as Record<string, string>;
}

function strings(name: string, value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && item !== "")) {
    throw new Error(`The config: ${name} must be a list of non-empty strings`);
  }
  return value as string[];
}
