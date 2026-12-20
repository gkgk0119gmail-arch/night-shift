import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomicSync } from "@future-agi/omega-core";
import type { QueueItem } from "./issue-queue.ts";
import { spending, timeline, UNPRICED_ALLOWANCE_USD, type Spending, type Timeline } from "./night-figures.ts";
import { readNightLog, type LogEntry } from "./night-log.ts";
import { issuePath, issueUrl } from "./sonar-issues.ts";
import { pullUrl } from "./github.ts";
import { clashes, type NightState } from "./state-file.ts";
import { fixBranch } from "./target-repo.ts";

/** Longer text keeps its start and its end, because test output names the failure last. */
const MAX_TEXT = 300;
const START_TEXT = 110;
const MAX_FULL_TEXT = 2_500;
/** The folders of an absolute path, which say more about this Mac than about the issue. */
const FOLDERS = /(?<![\w./:])(?:file:\/\/)?\/(?:[^\s/:]+\/)+/g;

/** Plain-language names. A rule missing here is named by SonarQube's message about its first issue. */
const RULES: Readonly<Record<string, string>> = {
  "python:S1656": "A variable assigned to itself",
  "python:S3984": "An exception created but never raised",
  "python:S6729": "`np.where` used where `np.nonzero` is meant",
  "python:S6985": "`torch.load` that could run code hidden in a file",
  "pythonsecurity:S8707": "File paths from the command line used without a check",
};

/**
 * Writes the morning report and returns its path. Everything it says about the night comes from the log and
 * the saved state. `target` is the target's folder, used only to spell out commands for a person.
 */
export function writeReport(dir: string, logPath: string, state: NightState, target: string): string {
  const { entries, unreadableLines } = readNightLog(logPath);
  const runId = state.night?.runId;
  const own = entries.filter((entry) => entry.runId === runId);
  const end = (own.find((entry) => entry.event === "night_ended") ?? own.at(-1))?.time;
  if (!runId || !end) throw new Error("There is no whole night to report on");
  const text = renderReport(entries, state, target, unreadableLines.length);
  // Two nights can end on the same date. Each keeps its own report.
  for (let n = 1; ; n++) {
    const path = join(dir, `${isoDate(Date.parse(end))}${n === 1 ? "" : `-${n}`}.md`);
    if (existsSync(path) && !readFileSync(path, "utf8").includes(runId)) continue;
    writeFileAtomicSync(path, text);
    return path;
  }
}

/** `log` may hold other runs too; fixes from earlier ones are named as such. */
export function renderReport(log: readonly LogEntry[], state: NightState, target: string, unreadableLines = 0): string {
  const { night, queue, combined, repository } = state;
  if (!night) throw new Error("There is no whole night to report on");
  const all = log.filter((entry) => entry.runId === night.runId);
  const ended = all.findIndex((entry) => entry.event === "night_ended");
  const own = ended === -1 ? all : all.slice(0, ended + 1);
  const ending = own[ended];
  const time = timeline(own);
  const cost = spending(own);
  const git = `git -C ${shellWord(target)}`;
  /** The npm command for this mode. */
  const npm = (command: string) => `\`npm run ${command}${repository ? ":gate" : ""}\``;
  const pullLink = ({ pull }: QueueItem) => (repository && pull?.number !== undefined ? `[PR #${pull.number}](${pullUrl(repository, pull.number)})` : undefined);

  // The run that touched an issue last, apart from combining and reworks, is the one that decided it.
  const lastRun = (key: string) => log.findLast((entry) => entry.issueKey === key && entry.step !== "combine" && !entry.rework)?.runId;
  const earlier = (item: QueueItem) => lastRun(item.issue.key) !== undefined && lastRun(item.issue.key) !== night.runId;
  // An issue in rework is fixed too: its first fix passed.
  const fixed = queue.filter((item) => (item.status === "done" || item.rework) && !item.alreadyClosed);
  const alreadyClosed = queue.filter((item) => item.alreadyClosed && !earlier(item));
  const fixedTonight = fixed.filter((item) => !earlier(item));
  const forPerson = queue.filter((item) => item.status === "needs_human");
  const forPersonTonight = forPerson.filter((item) => !earlier(item)).length;
  const unfinished = queue.filter((item) => !item.rework && (item.status === "pending" || item.status === "in_progress"));

  const fixes = new Map(combined?.fixes.map((fix) => [fix.key, fix]));
  const together = [...fixes.values()].filter((fix) => fix.leftOut === undefined).length;
  const leftOut = fixed.flatMap((item) => {
    const fix = fixes.get(item.issue.key);
    if (fix?.leftOut === undefined) return [];
    const { rework } = item;
    const waiting = rework ? rework.result !== "failed" && !fix.rework : clashes(fix.leftOut);
    return [{ item, waiting, reason: rework?.result === "failed" ? rework.reason : fix.leftOut }];
  });
  const waiting = leftOut.filter((fix) => fix.waiting);
  const stuck = leftOut.filter((fix) => !fix.waiting);

  const lines: string[] = [];
  const section = (title: string, body: readonly string[]) => lines.push(`## ${title}`, "", ...body, "");

  const total = fixedTonight.length + forPersonTonight + unfinished.length;
  const reworkedTonight = new Set(own.filter((entry) => entry.rework && entry.step === "record").map((entry) => entry.issueKey));
  const nowTogether = [...reworkedTonight].filter((key) => key !== null && fixes.get(key)?.rework && fixes.get(key)?.leftOut === undefined).length;
  const result = total === 0 ? "No new issues to fix tonight." : `Fixed ${fixedTonight.length} of ${plural(total, "issue")} tonight; ${forPersonTonight} for a person, ${unfinished.length} not finished.`;
  const reworks = reworkedTonight.size === 0 ? "" : ` ${nowTogether} of ${plural(reworkedTonight.size, "clashing fix", "clashing fixes")} now in night/combined after a rework.`;
  const how = !ending ? "The night has not ended yet." : ending.result === "stopped" ? "A person stopped the night early." : "The night ran to its planned end.";
  const sonarMs = time.waits.get("sonarqube")?.ms ?? 0;
  const waitingMs = [...time.waits.values()].reduce((sum, wait) => sum + wait.ms, 0) - sonarMs;
  const lostMs = time.gaps.reduce((sum, gap) => sum + gap.to - gap.from, 0);
  lines.push(
    `# Night Shift report, ${isoDate(time.end)}`,
    "",
    `**${result}${reworks} ${how}**`,
    "",
    `On duty from ${stamp(time.start)} to ${stamp(time.end)} (planned end ${stamp(Date.parse(night.plannedEnd))}), ${duration(time.end - time.start)}:`,
    "",
    `- Working: ${duration(time.workingMs)}`,
    ...(repository ? [`- Waiting for SonarQube to analyse a fix: ${duration(sonarMs)}`] : []),
    `- Waiting${repository ? " for anything else" : ""}: ${duration(waitingMs)}. Waiting is not work, and no overtime is claimed for it.`,
    `- Not running at all: ${duration(lostMs)}`,
    `- Longest unbroken stretch: ${duration(time.longestMs)}`,
    "",
  );

  const moment = momentOfTheNight(own, queue, time);
  section("The moment of the night", [moment.text]);

  const leftovers = own.filter((entry) => entry.event === "leftover");
  const signIn = own.some((entry) => entry.result === "trouble" && entry.reason === "sign-in problem");
  const decisions = [
    ...(together === 0 || !combined ? [] : [
      `Review the ${plural(together, "combined fix", "combined fixes")}, then push them yourself. Night Shift never pushes.\n` +
        `   - Review: \`${git} log -p ${combined.base.slice(0, 7)}..night/combined\`\n` +
        `   - Push: \`${git} push "$(${git} remote get-url origin)" night/combined\``,
    ]),
    ...forPerson.map((item) => {
      const commit = fixCommit(log, item);
      const pr = pullLink(item);
      const { pull } = item;
      if (pr && pull?.merge) return `${link(item)} is merged with ${pr}, but SonarQube ${pull.result === "still_open" ? "still shows it open on main" : "did not confirm it"}. Fix the rest by hand, or accept it on SonarQube Cloud.`;
      if (pr) return `Fix ${link(item)} by hand, or accept it on SonarQube Cloud. The last try is in ${pr}, which is ${pull?.closed === "closed" ? "closed and not merged" : "not merged and was left as it is: look at it, then close or merge it yourself"}.`;
      return `Fix ${link(item)} by hand, or accept it on SonarQube Cloud.${commit ? ` The rejected try: \`${git} show ${commit}\`` : ""}`;
    }),
    ...stuck.map(({ item, reason }) =>
      `${link(item)} is fixed on its own branch but could not be combined${item.rework ? ", not even with a rework" : ""}. Add it by hand or leave it: \`${git} show ${fixCommit(log, item) ?? branch(item)}\`\n` +
        `   - Why: ${brief(reason)}`),
    ...(waiting.length === 0 ? [] : [
      `${plural(waiting.length, "fix is", "fixes are")} good alone but ${waiting.length === 1 ? "clashes" : "clash"} with a neighbour: ${waiting.map(({ item }) => link(item)).join(", ")}. ` +
        "The next night gives each one rework: `npm run night`",
    ]),
    ...unfinished.filter((item) => item.pull?.number !== undefined && !item.pull.result).map((item) =>
      `Nothing to do yet for ${link(item)}: ${pullLink(item)} ${item.pull?.merge ? "is merged, and SonarQube has not analysed main since" : "waits for SonarQube"}. The next night goes on with it: ${npm("night")}`),
    ...leftovers.map(({ message = "" }) => `${safe(message)} Night Shift does not evict strangers.`),
    ...(signIn ? ["Check the Claude sign-in, which failed during the night: `tirion auth status`"] : []),
  ];
  section("Your decisions", decisions.length === 0 ? ["None. Enjoy the silence."] : decisions.map((text, i) => `${i + 1}. ${text}`));

  const retried = fixedTonight.filter((item) => item.rejections > 0);
  section("Fixed", fixed.length === 0 ? ["Nothing. The bugs had a quiet night too."] : [
    ...(fixedTonight.length === 0 ? []
      : retried.length === 0 ? ["- No fix needed a second try."]
      : [`- ${retried.length} of ${plural(fixedTonight.length, "fix", "fixes")} needed a second try. ${firstTries(own, retried)}`]),
    ...reworkLine(reworkedTonight, queue),
    ...(together === 0 ? [] : [`- Together in the local branch \`night/combined\`, tests passing: ${plural(together, "fix", "fixes")}.`]),
    repository
      ? "- \"Fixed\" means that the tests passed, the Inspector agreed, the pull request passed SonarQube's quality gate, and SonarQube then closed the issue on main."
      : "- \"Fixed\" means the target's tests pass and the Inspector agreed. SonarQube has **not** re-analysed these fixes, because nothing was pushed.",
    ...[...Map.groupBy(fixed, (item) => item.issue.rule)].flatMap(([rule, items]) => [
      "",
      `**${RULES[rule] ?? safe(items[0]!.issue.message)}** (${safe(rule)}, ${items.length})`,
      "",
      ...items.map((item) => {
        const { result } = item.rework ?? {};
        const pr = pullLink(item);
        const notes = [
          ...(pr ? [pr] : []),
          ...(item.pull?.result === "confirmed" ? ["confirmed by SonarQube"] : []),
          ...(earlier(item) ? ["earlier run"] : item.rejections > 0 ? ["second try"] : []),
          ...(result === "passed" ? ["reworked"] : result === "covered" ? ["a neighbour's fix covers it"] : []),
          ...(leftOut.some((fix) => fix.item === item) ? ["not combined"] : []),
        ];
        return [`- ${link(item)} \`${fixCommit(log, item) ?? "commit not in the log"}\``, ...notes].join(" · ");
      }),
    ]),
  ]);

  if (repository) {
    const steps = own.filter((entry) => entry.event === "step");
    const count = (step: string, result: string) => steps.filter((entry) => entry.step === step && entry.result === result).length;
    const caught = steps.filter((entry) => entry.step === "gate" && entry.result === "rejected");
    section("SonarQube's quality gate", [
      `- Passed: ${count("gate", "passed")}. Merged: ${count("merge", "ok")}. Confirmed closed on main: ${count("confirm", "confirmed")}. Still open after the merge: ${count("confirm", "still_open")}.`,
      `- Stopped by the gate, after the tests and the Inspector had passed: ${caught.length}.`,
      ...caught.flatMap(({ issueKey, attempt = 1, message = "" }) => {
        const item = queue.find(({ issue }) => issue.key === issueKey);
        return item ? [`  - ${link(item)}, try ${attempt}: ${brief(message)}`] : [];
      }),
      ...alreadyClosed.map((item) => `- ${link(item)} was closed on SonarQube before its turn, so nothing was done. It does not count as fixed.`),
    ]);
  }

  const why = own.some((entry) => entry.event === "cost_limit") ? "the cost limit came first"
    : ending?.result === "stopped" ? "the night was stopped first"
    : ending ? "the night ended first" : "still in the queue";
  const notFixed = [
    ...forPerson.map((item) => `- ${link(item)}: ${item.issue.key === moment.key ? "see the moment of the night." : brief(item.lastRejectionReason ?? "No reason was saved")}`),
    ...unfinished.map((item) => `- ${link(item)}: not finished, ${why}.${item.lastRejectionReason === undefined ? "" : ` Last rejection: ${brief(item.lastRejectionReason)}`}`),
  ];
  section("Not fixed", notFixed.length === 0 ? ["Every issue in scope is fixed."] : notFixed);

  if (night.outOfScope.length > 0) {
    section("Out of scope", [
      `${plural(night.outOfScope.length, "issue")}, never attempted:`,
      "",
      ...[...Map.groupBy(night.outOfScope, (issue) => issue.reason)].map(([reason, group]) => `- ${group.length} × ${safe(reason)}`),
    ]);
  }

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
    ...(failed === 0 ? [] : [`- Unexpected failures: ${failed}. See them with ${npm("log")}.`]),
    `- SonarQube checks: ${checks.length}, of which ${badChecks} failed. ${plural(added, "issue")} queued.`,
    ...(unreadableLines === 0 ? [] : [`- Unreadable log lines: ${unreadableLines}, probably cut off by a kill.`]),
  ]);

  const runs = own.filter((entry) => entry.agent !== null);
  const reworkRuns = runs.filter((entry) => entry.rework);
  section("Cost", [
    `- ${usd(cost)} for ${plural(runs.length, "agent run")}, by Tirion's estimate. On a subscription this is usage, not a bill.`,
    ...(reworkRuns.length === 0 ? [] : [`- Reworks: ${usd(spending(reworkRuns)).toLowerCase()} of that, for ${plural(reworkRuns.length, "agent run")}.`]),
    ...(cost.incomplete === 0 ? [] : [
      `- The total is incomplete: part of the cost of ${plural(cost.incomplete, "run")} is unknown. Each counted $${UNPRICED_ALLOWANCE_USD.toFixed(2)} extra towards the limit.`,
    ]),
    `- Counted towards the limit: $${cost.countedUsd.toFixed(2)} of $${night.costLimitUsd.toFixed(2)}.`,
  ]);

  const reasons = [...fixed, ...forPerson].map((item) => {
    const { key } = item.issue;
    const reason = log.findLast((entry) => entry.issueKey === key && entry.step === "record" && (!entry.rework || item.rework?.result !== "failed"))?.message;
    return `- **${safe(place(item))}** (${key}): ${safe(reason ?? item.lastRejectionReason ?? "Not in the log", MAX_FULL_TEXT)}`;
  });
  if (reasons.length > 0) lines.push("<details>", "<summary>The full reason for every verdict</summary>", "", ...reasons, "", "</details>", "");
  lines.push(`Run ${night.runId}. Built from the log and the saved state, without a model. Rebuild it with ${npm("report")}.`, "");
  return lines.join("\n");
}

/** The first of these that happened, in this order. No model and no judgement: the same log gives the same moment. */
function momentOfTheNight(own: readonly LogEntry[], queue: readonly QueueItem[], time: Timeline): { text: string; key?: string } {
  const find = (step: LogEntry["step"], matches: (entry: LogEntry) => boolean) => {
    for (const entry of own) {
      if (entry.event !== "step" || entry.step !== step || !matches(entry)) continue;
      const item = queue.find(({ issue }) => issue.key === entry.issueKey);
      if (item) return { entry, item };
    }
    return undefined;
  };
  const tryName = ({ attempt = 1, rework }: LogEntry) => (rework ? "rework" : attempt === 1 ? "first try" : "second try");

  // With a gate, what SonarQube did comes first: it had the last word.
  const stillOpen = find("confirm", ({ result }) => result === "still_open");
  if (stillOpen) {
    const text = `The fix for ${link(stillOpen.item)} passed the tests, the Inspector and the quality gate, and was merged. Then SonarQube analysed main and still listed the issue. It is not counted as fixed.`;
    return { text, key: stillOpen.item.issue.key };
  }
  const stoppedByGate = find("gate", ({ result }) => result === "rejected");
  if (stoppedByGate) {
    const { entry, item } = stoppedByGate;
    const after = item.status === "done" ? "The second try got it right." : item.status === "needs_human" ? "It is on your desk now." : "";
    const text = `At ${clockTime(Date.parse(entry.time))} SonarQube stopped the Fixer's ${tryName(entry)} at ${link(item)}, which had passed every test and the Inspector. ${brief(entry.message ?? "", 450)}. ${after}`;
    return { text: text.trim(), key: item.issue.key };
  }
  // 1. The Inspector rejected a fix. It is only asked after the tests passed, so the fix looked right.
  const caught = find("inspect", ({ agent, result }) => agent === "inspector" && result === "rejected");
  if (caught) {
    const { entry, item } = caught;
    const after =
      entry.rework ? "The first fix stays on its own branch."
      : item.status === "needs_human" ? "It is on your desk now."
      : item.status === "done" || item.rework ? "The second try got it right." : "";
    const text =
      `At ${clockTime(Date.parse(entry.time))} the Fixer's ${tryName(entry)} at ${link(item)} passed every test. ` +
      `The Inspector read it and still said no: "${brief(entry.message ?? "", 450)}" ${after}`;
    return { text: text.trim(), key: item.issue.key };
  }
  // 2. The night was killed and went on.
  const gap = time.gaps.find(({ killed }) => killed);
  if (gap) return { text: `Someone pulled the plug at about ${clockTime(gap.from)}. Night Shift was back at ${clockTime(gap.to)} and went on where it had stopped.` };
  // 3. A clashing fix found its place.
  const rework = find("record", (entry) => entry.rework === true && entry.result === "passed");
  if (rework) {
    const how = rework.item.rework?.result === "covered"
      ? "The Fixer looked again and found nothing left to do, and the Inspector agreed: a neighbour's fix already covers it."
      : "The Fixer redid it on top of the others, and it passed again.";
    return { text: `The fix for ${link(rework.item)} was good but clashed with its neighbours. ${how}` };
  }
  const confirmed = find("confirm", ({ result }) => result === "confirmed");
  if (confirmed) return { text: `At ${clockTime(Date.parse(confirmed.entry.time))} SonarQube closed ${link(confirmed.item)} on main: the first fix of the night that it confirmed itself.` };
  // 4. Plain checks stopped a fix before the Inspector saw it.
  const stopped = find("inspect", ({ agent, result }) => agent === null && result === "rejected");
  if (stopped) return { text: `The Fixer's ${tryName(stopped.entry)} at ${link(stopped.item)} never reached the Inspector: ${brief(stopped.entry.message ?? "")}` };
  // 5. A second try worked.
  const second = find("record", ({ attempt, result }) => attempt === 2 && result === "passed");
  if (second) return { text: `${link(second.item)} took two tries. The second one passed the tests and the Inspector.` };
  // 6. Nothing of the kind.
  const checks = own.filter((entry) => entry.event === "check").length;
  return { text: `No drama. SonarQube was asked for news ${plural(checks, "time")}, and the longest unbroken stretch was ${duration(time.longestMs)}.` };
}

/** What went wrong in the first tries of fixes that passed later, counted. */
function firstTries(own: readonly LogEntry[], retried: readonly QueueItem[]): string {
  const causes = retried.map(({ issue }) => {
    const entry = own.find(
      ({ issueKey, rework, step, result }) =>
        issueKey === issue.key && !rework && ((step === "fix" && result === "error") || ((step === "gate" || step === "merge") && result === "rejected") || (step === "inspect" && (result === "rejected" || result === "error"))),
    );
    if (!entry) return "it failed in an earlier run";
    if (entry.step === "gate") return "SonarQube's quality gate said no";
    if (entry.step === "merge") return "it conflicted with main";
    if (entry.step === "fix") return entry.message === "The Fixer changed nothing" ? "the Fixer changed nothing" : "the Fixer did not finish its work";
    if (entry.agent === null) return "the tests or the check of the change failed";
    return entry.result === "error" ? "the Inspector gave no usable verdict" : "the Inspector said no";
  });
  return `The first time, ${[...Map.groupBy(causes, (cause) => cause)].map(([cause, group]) => `${cause} (${group.length})`).join(", ")}.`;
}

function reworkLine(tonight: ReadonlySet<string | null>, queue: readonly QueueItem[]): string[] {
  if (tonight.size === 0) return [];
  const count = (result: string) => queue.filter(({ issue, rework }) => tonight.has(issue.key) && rework?.result === result).length;
  return [`- ${plural(tonight.size, "rework")} of fixes that clashed: ${count("passed")} redone, ${count("covered")} already covered by a neighbour's fix, ${count("failed")} failed.`];
}

const WAITS: Readonly<Record<string, string>> = {
  watch: "nothing to do, watching SonarQube for new issues",
  sonarqube: "SonarQube was analysing a pull request or main",
  trouble: "pausing after trouble, before another try",
  "cost limit": "the cost limit was reached",
};

/** Whether the commit that counts is the rework and not the first fix. */
function reworked({ rework }: QueueItem): boolean {
  return rework?.result === "passed";
}

function branch(item: QueueItem): string {
  return `night/${fixBranch(item.issue.key, reworked(item))}`;
}

function fixCommit(log: readonly LogEntry[], item: QueueItem): string | undefined {
  const message = log.findLast(
    (entry) => entry.issueKey === item.issue.key && entry.step === "fix" && entry.result === "ok" && (entry.rework === true) === reworked(item),
  )?.message;
  return /\b([0-9a-f]{7})[0-9a-f]{33}\b/.exec(message ?? "")?.[1];
}

function place({ issue }: QueueItem): string {
  return `${issuePath(issue)}${issue.line === undefined ? "" : `:${issue.line}`}`;
}

/** File and line, linked to the issue on SonarQube Cloud. */
function link(item: QueueItem): string {
  return `[${safe(place(item))}](${issueUrl(item.issue)})`;
}

/** The first sentences that fit. Program output has line breaks and keeps its end instead. */
function brief(text: string, max = MAX_TEXT): string {
  if (text.length <= max || text.trim().includes("\n")) return safe(text, max);
  let short = "";
  for (const sentence of text.split(/(?<=[.!?]) (?=[A-Z])/)) {
    if (short.length + sentence.length > max) break;
    short += `${short && " "}${sentence}`;
  }
  return safe(short || text, max);
}

/** Text from SonarQube, a model or a test run: one line that cannot pass for Markdown or HTML. */
function safe(text: string, max = MAX_TEXT): string {
  const line = text.replace(/[\p{C}\s]+/gu, " ").replace(FOLDERS, "…/").trim();
  const short = line.length > max ? `${line.slice(0, START_TEXT)} … ${line.slice(START_TEXT - max)}` : line;
  return short.replace(/[\\`*_[\]<>|~#!]/g, "\\$&");
}

function shellWord(text: string): string {
  return /^[\w./-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`;
}

function usd({ knownUsd, incomplete }: Spending): string {
  return `${incomplete === 0 ? "" : "At least "}$${knownUsd.toFixed(2)}`;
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

/** The local time, as HH:MM. */
function clockTime(time: number): string {
  const date = new Date(time);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** The local date and time, to the minute. */
function stamp(time: number): string {
  return `${isoDate(time)} ${clockTime(time)}`;
}
