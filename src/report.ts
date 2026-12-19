import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomicSync } from "@future-agi/omega-core";
import type { QueueItem } from "./issue-queue.ts";
import { spending, timeline, UNPRICED_ALLOWANCE_USD } from "./night-figures.ts";
import { readNightLog, type LogEntry } from "./night-log.ts";
import { issuePath } from "./sonar-issues.ts";
import type { NightState } from "./state-file.ts";

/** Longer text keeps its start and its end, because test output names the failure last. */
const MAX_TEXT = 300;
const START_TEXT = 110;
/** The folders of an absolute path, which say more about this Mac than about the issue. */
const FOLDERS = /(?<![\w./:])(?:file:\/\/)?\/(?:[^\s/:]+\/)+/g;

/** Writes the morning report from the log and the saved state alone, and returns its path. */
export function writeReport(dir: string, logPath: string, state: NightState): string {
  const { entries, unreadableLines } = readNightLog(logPath);
  const runId = state.night?.runId;
  const own = entries.filter((entry) => entry.runId === runId);
  const end = (own.find((entry) => entry.event === "night_ended") ?? own.at(-1))?.time;
  if (!runId || !end) throw new Error("There is no whole night to report on");
  const text = renderReport(entries, state, unreadableLines.length);
  // Two nights can end on the same date. Each keeps its own report.
  for (let n = 1; ; n++) {
    const path = join(dir, `${isoDate(Date.parse(end))}${n === 1 ? "" : `-${n}`}.md`);
    if (existsSync(path) && !readFileSync(path, "utf8").includes(runId)) continue;
    writeFileAtomicSync(path, text);
    return path;
  }
}

/** `log` may hold other runs too; fixes from earlier ones are named as such. */
export function renderReport(log: readonly LogEntry[], state: NightState, unreadableLines = 0): string {
  const { night, queue, combined } = state;
  if (!night) throw new Error("There is no whole night to report on");
  const all = log.filter((entry) => entry.runId === night.runId);
  const ended = all.findIndex((entry) => entry.event === "night_ended");
  const own = ended === -1 ? all : all.slice(0, ended + 1);
  const ending = own[ended];
  const time = timeline(own);
  const cost = spending(own);

  // The run that touched an issue last, apart from combining, is the one that decided it.
  const lastRun = (key: string) => log.findLast((entry) => entry.issueKey === key && entry.step !== "combine")?.runId;
  const earlier = (item: QueueItem) => lastRun(item.issue.key) !== undefined && lastRun(item.issue.key) !== night.runId;
  const fixed = queue.filter((item) => item.status === "done");
  const fixedTonight = fixed.filter((item) => !earlier(item));
  const forPerson = queue.filter((item) => item.status === "needs_human");
  const unfinished = queue.filter((item) => item.status === "pending" || item.status === "in_progress");
  const leftOut = combined?.fixes.filter((fix) => fix.leftOut !== undefined) ?? [];
  const together = (combined?.fixes.length ?? 0) - leftOut.length;
  const waitingMs = [...time.waits.values()].reduce((sum, wait) => sum + wait.ms, 0);
  const lostMs = time.gaps.reduce((sum, gap) => sum + gap.to - gap.from, 0);
  const lines: string[] = [];
  const section = (title: string, body: readonly string[]) => lines.push(`## ${title}`, "", ...body, "");

  const forPersonTonight = forPerson.filter((item) => !earlier(item)).length;
  const total = fixedTonight.length + forPersonTonight + unfinished.length;
  const how = !ending ? "The night has not ended yet." : ending.result === "stopped" ? "A person stopped the night early." : "The night ran to its planned end.";
  lines.push(
    `# Night Shift report, ${isoDate(time.end)}`,
    "",
    `**Fixed ${fixedTonight.length} of ${plural(total, "issue")} tonight; ${forPersonTonight} for a person, ${unfinished.length} not finished. ${how}**`,
    "",
    `On duty from ${stamp(time.start)} to ${stamp(time.end)} (planned end ${stamp(Date.parse(night.plannedEnd))}), ${duration(time.end - time.start)}:`,
    "",
    `- Working: ${duration(time.workingMs)}`,
    `- Waiting: ${duration(waitingMs)}. Waiting is not work, and no overtime is claimed for it.`,
    `- Not running at all: ${duration(lostMs)}`,
    `- Longest unbroken stretch: ${duration(time.longestMs)}`,
    "",
    "SonarQube has **not** re-analysed these fixes, because nothing was pushed. \"Fixed\" means the target's tests pass and the Inspector agreed.",
    "",
  );

  section("Fixed", [
    ...(fixed.length === 0 ? ["Nothing. The bugs had a quiet night too."] : [
      "| Issue | File | Rule | Branch | Commit | Inspector |",
      "|---|---|---|---|---|---|",
      ...fixed.map((item) => {
        const { key, rule } = item.issue;
        const reason = log.findLast((entry) => entry.issueKey === key && entry.step === "record")?.message;
        return row([`${key}${earlier(item) ? " (earlier run)" : ""}`, place(item), rule, `night/${key}`, fixCommit(log, key), reason ?? "Not in the log"]);
      }),
    ]),
    ...(together === 0 ? [] : ["", `Together in the local branch \`night/combined\`, tests passing: ${plural(together, "fix", "fixes")}.`]),
  ]);

  const notFixed = forPerson.map((item) => row([item.issue.key, place(item), item.issue.rule, item.lastRejectionReason ?? "No reason was saved"]));
  const why = own.some((entry) => entry.event === "cost_limit") ? "the cost limit came first"
    : ending?.result === "stopped" ? "the night was stopped first"
    : ending ? "the night ended first" : "still in the queue";
  for (const item of unfinished) {
    const last = item.lastRejectionReason === undefined ? "" : ` Last rejection: ${item.lastRejectionReason}`;
    notFixed.push(row([item.issue.key, place(item), item.issue.rule, `Not finished: ${why}.${last}`]));
  }
  section("Not fixed", [
    ...(notFixed.length === 0 ? ["Every issue in scope is fixed."] : ["| Issue | File | Rule | Why |", "|---|---|---|---|", ...notFixed]),
    ...(night.outOfScope.length === 0 ? [] : [
      "",
      `Out of scope, never attempted (${night.outOfScope.length}):`,
      "",
      ...[...Map.groupBy(night.outOfScope, (issue) => issue.reason)].map(([reason, group]) => `- ${group.length} × ${safe(reason)}`),
    ]),
  ]);

  const leftovers = own.filter((entry) => entry.event === "leftover");
  const signIn = own.findLast((entry) => entry.result === "trouble" && entry.reason === "sign-in problem");
  const decisions = [
    ...(together === 0 ? [] : ["Review `night/combined`, then push it yourself. Night Shift never pushes."]),
    ...leftOut.map(({ key, leftOut: reason = "" }) => `\`night/${key}\` is fine alone but not in \`night/combined\`: ${safe(reason)}`),
    ...(forPerson.length === 0 ? [] : [`Fix by hand, or accept in SonarQube: ${forPerson.map((item) => `\`${item.issue.key}\``).join(", ")}.`]),
    ...leftovers.map(({ message = "" }) => `${safe(message)} Night Shift does not evict strangers.`),
    ...(signIn ? ["Check the Claude sign-in with `tirion auth status`. It failed during the night."] : []),
  ];
  section("Your decisions", decisions.length === 0 ? ["None. Enjoy the silence."] : decisions.map((text, i) => `${i + 1}. ${text}`));

  const checks = own.filter((entry) => entry.event === "check");
  const badChecks = checks.filter((entry) => entry.result !== "ok").length;
  const added = checks.reduce((sum, entry) => sum + (entry.added ?? 0), 0);
  const troubles = Map.groupBy(own.filter((entry) => entry.result === "trouble"), (entry) => entry.reason ?? "unknown");
  const failed = own.filter((entry) => entry.event === "failure").length;
  section("Interruptions and waiting", [
    ...time.gaps.map(({ from, to, killed }) =>
      killed ? `- Killed and resumed: last sign of life ${stamp(from)}, back ${stamp(to)} (${duration(to - from)} lost at most).`
      : `- Not running from ${stamp(from)} to ${stamp(to)} (${duration(to - from)}): the Mac slept, or the process was suspended.`),
    ...(time.gaps.length === 0 ? ["- No interruptions."] : []),
    ...[...time.waits].map(([reason, { count, ms }]) => `- Waited ${duration(ms)} in ${plural(count, "stretch", "stretches")}: ${WAITS[reason] ?? safe(reason)}.`),
    ...[...troubles].map(([reason, group]) => `- ${safe(reason)}: ${plural(group.length, "time")}, first ${stamp(Date.parse(group[0]!.time))}, last ${stamp(Date.parse(group.at(-1)!.time))}. No issue lost a retry over it.`),
    ...(failed === 0 ? [] : [`- Unexpected failures: ${failed}. Details are in the log.`]),
    `- SonarQube checks: ${checks.length}, of which ${badChecks} failed. ${plural(added, "issue")} queued.`,
    ...(unreadableLines === 0 ? [] : [`- Unreadable log lines: ${unreadableLines}, probably cut off by a kill.`]),
  ]);

  const runs = own.filter((entry) => entry.agent !== null).length;
  section("Cost", [
    `${cost.incomplete === 0 ? "" : "At least "}$${cost.knownUsd.toFixed(2)} for ${plural(runs, "agent run")}, by Tirion's estimate. On a subscription this is usage, not a bill.`,
    ...(cost.incomplete === 0 ? [] : [
      "",
      `The total is incomplete: ${plural(cost.incomplete, "run")} had calls without a price or was cut off. Each counted $${UNPRICED_ALLOWANCE_USD.toFixed(2)} extra towards the limit.`,
    ]),
    "",
    `Counted towards the limit: $${cost.countedUsd.toFixed(2)} of $${night.costLimitUsd.toFixed(2)}.`,
  ]);
  lines.push(`Run ${night.runId}. Built from the log and the saved state, without a model. Rebuild it with \`npm run report\`.`, "");
  return lines.join("\n");
}

const WAITS: Readonly<Record<string, string>> = {
  watch: "nothing to do, watching SonarQube for new issues",
  trouble: "pausing after trouble, before another try",
  "cost limit": "the cost limit was reached",
};

function fixCommit(log: readonly LogEntry[], key: string): string {
  const message = log.findLast((entry) => entry.issueKey === key && entry.step === "fix" && entry.result === "ok")?.message;
  return /\b([0-9a-f]{7})[0-9a-f]{33}\b/.exec(message ?? "")?.[1] ?? "Not in the log";
}

function place({ issue }: QueueItem): string {
  return `${issuePath(issue)}${issue.line === undefined ? "" : `:${issue.line}`}`;
}

function row(cells: readonly string[]): string {
  return `| ${cells.map(safe).join(" | ")} |`;
}

/** Text from SonarQube, a model or a test run: one short line that cannot pass for Markdown or HTML. */
function safe(text: string): string {
  const line = text.replace(/[\p{C}\s]+/gu, " ").replace(FOLDERS, "…/").trim();
  const short = line.length > MAX_TEXT ? `${line.slice(0, START_TEXT)} … ${line.slice(START_TEXT - MAX_TEXT)}` : line;
  return short.replace(/[\\`*_[\]<>|~#!]/g, "\\$&");
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

function duration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes === 0 && ms > 0) return "under a minute";
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** The local date, as YYYY-MM-DD. */
function isoDate(time: number): string {
  const date = new Date(time);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, "0")).join("-");
}

/** The local date and time, to the minute. */
function stamp(time: number): string {
  const date = new Date(time);
  return `${isoDate(time)} ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}
