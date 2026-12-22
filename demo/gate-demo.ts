// A demo target with a fake GitHub and a fake SonarQube Cloud, for testing the gate. Nothing here uses the network.
import childProcess from "node:child_process";
import fs from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Issue } from "../src/issue-queue.ts";
import { programPath } from "../src/programs.ts";
import { issuePath } from "../src/sonar-issues.ts";
import { createDemo, type Demo, type Scenario } from "./demo-target.ts";

// Taken now, so the kill points of test/fixtures/stop-at.ts do not include the fakes' own work.
const { execFileSync } = childProcess;
const { chmodSync, copyFileSync, existsSync, readFileSync, writeFileSync } = fs;

export const REPOSITORY = "demo/practice";

export interface FakePull {
  readonly number: number;
  readonly branch: string;
  readonly state: "open" | "closed";
  readonly title: string;
  readonly body: string;
  readonly head: string;
  readonly merge?: string;
  readonly comments?: readonly { readonly body: string }[];
}

export interface FakeTrouble {
  readonly method: string;
  readonly path: string;
  readonly stderr?: string;
  readonly after?: true;
  readonly push?: true;
}

interface FakeGitHub {
  repository: string;
  visibility: string;
  pulls: FakePull[];
  requests: { method: string; path: string; body?: Record<string, unknown> }[];
  trouble: FakeTrouble[];
}

/**
 * How SonarQube Cloud sees the code. An issue is open while its file holds its marker, `unused = 0` unless
 * said otherwise. In a pull request, `print(` is a new issue that passes the gate, and `eval(` one that fails it.
 */
export interface FakeSonar {
  readonly issues: readonly Issue[];
  readonly markers?: Record<string, string>;
  /** How long an analysis takes. */
  readonly delayMinutes?: number;
}

export interface GateDemo extends Demo {
  /** The folder of the fakes. */
  readonly fake: string;
  readonly gh: string;
  /** git in GitHub's copy. */
  remote(...args: string[]): string;
  github(): FakeGitHub;
  changeGitHub(change: (github: FakeGitHub) => void): void;
}

export function createGateDemo(dir: string, scenario: Scenario, sonar: FakeSonar): GateDemo {
  const demo = createDemo(dir, scenario);
  const fake = dirname(demo.tirion);
  const gh = join(fake, "gh.mjs");
  copyFileSync(fileURLToPath(new URL("./fake-gh.mjs", import.meta.url)), gh);
  chmodSync(gh, 0o755);
  const bare = join(fake, "remote.git");
  demo.git("init", "--quiet", "--bare", "--initial-branch=main", bare);
  const url = `https://github.com/${REPOSITORY}.git`;
  demo.git("config", `url.${bare}.insteadOf`, url); // git goes to the folder, Night Shift sees the address.
  demo.git("remote", "add", "origin", url);
  demo.git("push", "--quiet", "origin", "main");

  const config = JSON.parse(readFileSync(demo.configPath, "utf8")) as Record<string, unknown>;
  writeFileSync(demo.configPath, JSON.stringify({ ...config, gate: { repository: REPOSITORY } }));
  const file = join(fake, "github.json");
  const github = () => JSON.parse(readFileSync(file, "utf8")) as FakeGitHub;
  writeFileSync(file, JSON.stringify({ repository: REPOSITORY, visibility: "public", pulls: [], requests: [], trouble: [] } satisfies FakeGitHub));
  writeFileSync(join(fake, "sonar-gate.json"), JSON.stringify(sonar));
  return {
    ...demo,
    fake,
    gh,
    remote: (...args) => execFileSync(programPath("git"), args, { cwd: bare, encoding: "utf8" }).trim(),
    github,
    changeGitHub: (change) => {
      const now = github();
      change(now);
      writeFileSync(file, JSON.stringify(now));
    },
  };
}

/** SonarQube Cloud's API, over what is on the fake GitHub in `fake`. It notices a commit when it is asked something. */
export function fakeSonarApi(fake: string, now: () => number): (url: URL) => Promise<unknown> {
  const { issues, markers = {}, delayMinutes = 2 } = JSON.parse(readFileSync(join(fake, "sonar-gate.json"), "utf8")) as FakeSonar;
  const seenPath = join(fake, "sonar-seen.json");
  const git = (...args: string[]) => execFileSync(programPath("git"), args, { cwd: join(fake, "remote.git"), encoding: "utf8" });
  const raw = (issue: Issue) => ({ ...issue, status: "OPEN" });
  const marker = ({ key }: Issue) => markers[key] ?? "unused = 0";

  return async (url) => {
    const { pulls } = JSON.parse(readFileSync(join(fake, "github.json"), "utf8")) as FakeGitHub;
    const main = git("rev-parse", "main").trim();
    const seen: Record<string, number> = existsSync(seenPath) ? JSON.parse(readFileSync(seenPath, "utf8")) : { [main]: 0 };
    const heads = new Map(pulls.filter(({ state }) => state === "open").map(({ number, branch }) => [number, git("rev-parse", `refs/heads/${branch}`).trim()]));
    for (const sha of [main, ...heads.values()]) seen[sha] ??= now();
    writeFileSync(seenPath, JSON.stringify(seen));
    const analysed = (sha: string) => sha in seen && (seen[sha] === 0 || seen[sha]! + delayMinutes * 60_000 <= now());
    const file = (sha: string, issue: Issue) => git("show", `${sha}:${issuePath(issue)}`);
    const onMain = () => git("log", "--first-parent", "--format=%H", "main").trim().split("\n").filter(analysed);

    const newIssues = (sha: string) =>
      git("diff", "--name-only", `main...${sha}`).trim().split("\n").filter(Boolean).flatMap((path) =>
        git("show", `${sha}:${path}`).split("\n").flatMap((text, i) => (/print\(|eval\(/.test(text) ? [{
          ...{ key: `NEW-${sha.slice(0, 8)}-${i}`, rule: "python:S106", severity: "MAJOR", component: `demo:${path}`, line: i + 1, status: "OPEN" },
          message: "Do not call this. @someone [look](http://x)",
        }] : [])),
      );
    const page = (found: readonly unknown[]) => ({ paging: { pageIndex: 1, pageSize: 100, total: found.length }, issues: found });
    const query = url.searchParams;
    const failed = (sha: string) => git("diff", `main...${sha}`).includes("eval(");
    switch (url.pathname) {
      case "/api/project_pull_requests/list":
        return {
          pullRequests: [...heads].map(([number, sha]) => analysed(sha) ? {
            ...{ key: String(number), commit: { sha } },
            status: { qualityGateStatus: failed(sha) ? "ERROR" : "OK", bugs: 0, vulnerabilities: 0, codeSmells: newIssues(sha).length },
          } : { key: String(number) }),
        };
      case "/api/qualitygates/project_status":
        return { projectStatus: { status: "ERROR", conditions: [{ status: "ERROR", metricKey: "new_reliability_rating", errorThreshold: "1", actualValue: "3" }] } };
      case "/api/project_analyses/search":
        return { analyses: onMain().map((revision) => ({ revision })) };
      case "/api/issues/search": {
        const pull = query.get("pullRequest");
        if (pull !== null) return page(newIssues(heads.get(Number(pull))!));
        const last = onMain()[0]!;
        const isOpen = (issue: Issue) => file(last, issue).includes(marker(issue));
        const key = query.get("issues");
        if (key === null) return page(issues.filter(isOpen).map(raw));
        return page(issues.filter((issue) => issue.key === key).map((issue) => (isOpen(issue) ? raw(issue) : { ...issue, status: "CLOSED", resolution: "FIXED" })));
      }
      default:
        throw new Error(`fake SonarQube: unexpected ${url.pathname}`);
    }
  };
}
