import { readFileSync } from "node:fs";
import type { Issue } from "./issue-queue.ts";

export interface IssueList {
  readonly fetchedAt: string;
  /** Simple, local fixes first. */
  readonly inScope: readonly Issue[];
  readonly outOfScope: readonly { readonly issue: Issue; readonly reason: string }[];
}

const SEARCH_URL = "https://sonarcloud.io/api/issues/search";
const PAGE_SIZE = 100;
/** The API returns no results past this one. */
const MAX_RESULTS = 10_000;
const SEVERITIES = ["INFO", "MINOR", "MAJOR", "CRITICAL", "BLOCKER"];
const MAX_MESSAGE_LENGTH = 500;

/** How risky a fix for a rule is, from low to high. */
const RULE_RISK: Readonly<Record<string, number>> = {
  "python:S1656": 0, // Delete a self-assignment: no behavior to change.
  "python:S6729": 1, // np.where(c) to np.nonzero(c): documented as the same call.
  "python:S3984": 2, // An exception that is never raised: raising it would change behavior.
  "python:S6985": 6, // torch.load: the safe mode can refuse checkpoints that load today.
};
const UNKNOWN_RISK = 5;
/** Taint findings span several lines, and a fix restricts which paths a user may pass. */
const TAINT_RISK = 9;

/**
 * Reads every open issue of a public project's main branch, or with `pullRequest` the new ones of that pull
 * request. Throws, rather than return a partial list, when anything looks wrong.
 */
export async function fetchOpenIssues(
  project: string,
  fetchPage: (url: URL) => Promise<unknown> = fetchJson,
  only: { readonly pullRequest?: string } = {},
): Promise<Issue[]> {
  const issues = new Map<string, Issue>();
  let total = 0;
  for (let page = 1; page === 1 || issues.size < total; page++) {
    const url = new URL(SEARCH_URL);
    url.search = new URLSearchParams({ componentKeys: project, resolved: "false", ps: String(PAGE_SIZE), p: String(page), ...only }).toString();
    const body = asObject(await fetchPage(url));
    const paging = asObject(body["paging"]);
    const found = paging["total"];
    if (typeof found !== "number" || !Number.isInteger(found) || found < 0) throw new Error("SonarQube sent no valid issue count");
    if (found > MAX_RESULTS) throw new Error(`SonarQube has ${found} open issues, and its API returns only ${MAX_RESULTS}`);
    if (page > 1 && found !== total) throw new Error("The number of issues changed while reading them. Try again.");
    if (paging["pageIndex"] !== page || !Array.isArray(body["issues"])) throw new Error(`SonarQube sent no valid page ${page}`);
    total = found;
    const before = issues.size;
    for (const value of body["issues"]) {
      const issue = parseIssue(value, project);
      issues.set(issue.key, issue);
    }
    if (issues.size === before && issues.size < total) throw new Error(`SonarQube sent ${issues.size} of ${total} issues`);
  }
  if (issues.size !== total) throw new Error(`SonarQube sent ${issues.size} issues but counted ${total}`);
  return [...issues.values()];
}

/** Splits issues by scope and puts the low-risk ones first. `problem` says why a file is out of scope. */
export function sortIssues(issues: readonly Issue[], problem: (path: string) => string | undefined): Omit<IssueList, "fetchedAt"> {
  const sorted = issues.toSorted(
    (a, b) => risk(a) - risk(b) || a.component.localeCompare(b.component, "en") || (a.line ?? 0) - (b.line ?? 0) || a.key.localeCompare(b.key, "en"),
  );
  const inScope: Issue[] = [];
  const outOfScope: { issue: Issue; reason: string }[] = [];
  for (const issue of sorted) {
    const reason = problem(issuePath(issue));
    if (reason === undefined) inScope.push(issue);
    else outOfScope.push({ issue, reason });
  }
  return { inScope, outOfScope };
}

/** The in-scope issues of a file that `npm run fetch-issues` wrote. */
export function loadIssues(filePath: string): Issue[] {
  const { inScope } = asObject(JSON.parse(readFileSync(filePath, "utf8")));
  if (!Array.isArray(inScope)) throw new Error(`${filePath} is not an issue list. Run \`npm run fetch-issues\`.`);
  return inScope as Issue[]; // The state file checks every issue before it is queued.
}

/** SonarQube names a file `<project key>:<path>`, and a project key can itself contain colons. */
export function issuePath({ component }: Issue): string {
  return component.slice(component.lastIndexOf(":") + 1);
}

/** The page of an issue on SonarQube Cloud. */
export function issueUrl({ key, component }: Issue): string {
  const project = component.slice(0, component.lastIndexOf(":"));
  return `https://sonarcloud.io/project/issues?id=${encodeURIComponent(project)}&open=${encodeURIComponent(key)}`;
}

function risk({ rule }: Issue): number {
  if (rule.startsWith("pythonsecurity:")) return TAINT_RISK;
  return Object.hasOwn(RULE_RISK, rule) ? RULE_RISK[rule]! : UNKNOWN_RISK;
}

/**
 * Takes only the known fields from an issue, and only in their expected form. The key becomes a branch
 * name and the path a file name, so both are strict. The message is free text for the agents to read.
 */
function parseIssue(value: unknown, project: string): Issue {
  const { key, rule, severity, component, message, line } = asObject(value);
  const path = typeof component === "string" && component.startsWith(`${project}:`) ? component.slice(project.length + 1) : "";
  const valid =
    matches(key, /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/) &&
    matches(rule, /^[A-Za-z][\w-]{0,49}:[\w-]{1,50}$/) &&
    SEVERITIES.some((known) => known === severity) &&
    /^[^\p{C}\\:]{1,300}$/u.test(path) &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== "..") &&
    typeof message === "string" &&
    (line === undefined || (typeof line === "number" && Number.isInteger(line) && line > 0));
  // The value is quoted as JSON, so it cannot send control characters to the terminal.
  if (!valid) throw new Error(`SonarQube sent an issue in an unexpected form: ${JSON.stringify({ key, rule, severity, component, line }).slice(0, 500)}`);
  return {
    key,
    rule,
    severity: severity as string,
    component: `${project}:${path}`,
    message: message.replace(/[\p{C}\s]+/gu, " ").trim().slice(0, MAX_MESSAGE_LENGTH),
    ...(line === undefined ? {} : { line }),
  };
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}

export function asObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Expected a JSON object");
  return value as Record<string, unknown>;
}

export async function fetchJson(url: URL): Promise<unknown> {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`SonarQube answered ${response.status} for ${url}`);
  return response.json();
}
