import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { writeFileAtomicSync } from "@future-agi/omega-core";

export interface Launch {
  readonly command: string;
  readonly args: string[];
}

/**
 * Runs in front of every command. It stays the leader of the process group Omega creates, so its pid is
 * the group id and its command line keeps naming the record for as long as the command runs.
 *
 * - It claims the record by renaming it. If the claim fails, the command never starts: either a restart
 *   withdrew the record after Night Shift was killed, or the record could not be written.
 * - The trap keeps it alive while the command handles a stop signal.
 * - If Night Shift is gone when the command ends, it stops whatever the command left in the group.
 */
const LAUNCHER = [
  'record=$1; shift; echo "$$ $(date +%s)" > "$record.pending/process" && mv "$record.pending" "$record.running" || exit 125',
  'trap : TERM INT HUP; "$@"; status=$?; kill -0 $PPID 2>/dev/null || kill -KILL 0; exit $status',
].join("; ");

/** Allowed difference between a recorded start and the one `ps` reports in whole seconds. */
const START_TOLERANCE_MS = 3_000;
const STOP_GRACE_MS = 5_000;

/** What a process group was started for. `issueKey` is null for work on the combined branch. */
export interface Job {
  readonly name: string;
  readonly issueKey: string | null;
}

/** A process that may be ours but was left alone. `issueKey` is undefined when its record cannot be read. */
export interface Unproven {
  readonly issueKey: string | null | undefined;
  readonly message: string;
}

export interface ProcessInfo {
  readonly pid: number;
  readonly group: number;
  readonly startedAt: number;
  readonly command: string;
}

/**
 * Durable records of the process groups Night Shift starts, so a restart can stop what a SIGKILL left.
 *
 * Omega does not expose a child's pid in its public API, and a pid saved after the spawn would be lost
 * by a kill in between. So the record exists before the spawn, and the child adds its own pid to it.
 */
export class ChildProcesses {
  readonly #dir: string;

  constructor(dir: string) {
    this.#dir = resolve(dir);
  }

  /** Runs a command that `start` spawns from the launch it is given. The record goes once `start` settles. */
  async track<T>(job: Job, [command, ...args]: readonly [string, ...string[]], start: (launch: Launch) => Promise<T>): Promise<T> {
    const record = join(this.#dir, randomUUID());
    writeFileAtomicSync(join(`${record}.pending`, "job.json"), JSON.stringify({ ...job, createdAt: Date.now() }));
    try {
      return await start({ command: "/bin/sh", args: ["-c", LAUNCHER, "night-shift-child", record, command, ...args] });
    } finally {
      if (!retire(record, "pending")) retire(record, "running");
    }
  }

  /**
   * Stops every process group an earlier Night Shift left running and returns their names. One that
   * might be ours but cannot be proved to be is left alone and reported, and its record is kept.
   */
  async stopLeftovers(): Promise<{ stopped: string[]; unproven: Unproven[] }> {
    mkdirSync(this.#dir, { recursive: true });
    const stopped: string[] = [];
    const unproven: Unproven[] = [];
    for (const entry of readdirSync(this.#dir)) {
      const [token = "", status] = entry.split(".");
      const record = join(this.#dir, token);
      if (status === "done") rmSync(join(this.#dir, entry), { recursive: true, force: true });
      if (status !== "pending" && status !== "running") continue;
      // Retiring an unclaimed record keeps its child from ever starting the command.
      if (status === "pending" && retire(record, "pending")) continue;
      try {
        const name = await stopGroup(`${record}.running`, token);
        if (name !== undefined) stopped.push(name);
        retire(record, "running");
      } catch (error) {
        unproven.push({ issueKey: jobIssue(`${record}.running`), message: error instanceof Error ? error.message : String(error) });
      }
    }
    return { stopped, unproven };
  }
}

function jobIssue(record: string): string | null | undefined {
  try {
    return (JSON.parse(readFileSync(join(record, "job.json"), "utf8")) as Job).issueKey;
  } catch {
    return undefined;
  }
}

/** Stops the recorded group. Returns its name, or undefined when it had already ended. */
async function stopGroup(record: string, token: string): Promise<string | undefined> {
  const { name, createdAt } = JSON.parse(readFileSync(join(record, "job.json"), "utf8")) as { name: string; createdAt: number };
  const [pid = Number.NaN, claimedSeconds = Number.NaN] = readFileSync(join(record, "process"), "utf8").trim().split(" ").map(Number);
  if (!Number.isInteger(pid) || pid <= 1 || !Number.isInteger(claimedSeconds)) throw new Error(`Unreadable process record: ${record}`);

  const processes = listProcesses();
  const leader = processes.find((process) => process.pid === pid);
  if (!leader && !processes.some((process) => process.group === pid)) return undefined;

  // The pid was ours from its start until the claim, so any later owner of it started after the claim.
  const startMatches =
    leader !== undefined &&
    leader.startedAt >= createdAt - START_TOLERANCE_MS &&
    leader.startedAt <= claimedSeconds * 1000 + START_TOLERANCE_MS;
  const commandMatches = leader?.command.includes(token) === true;
  if (leader && !startMatches && !commandMatches) return undefined; // The pid now belongs to someone else.
  if (!startMatches || !commandMatches || leader?.group !== pid) {
    throw new Error(
      `Process group ${pid} may be the ${name} left by an earlier Night Shift, but that cannot be proved, so it was not stopped. ` +
        "Check it, and stop it if it is.",
    );
  }

  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    signalGroup(pid, signal);
    for (const deadline = Date.now() + STOP_GRACE_MS; Date.now() < deadline; await sleep(50)) {
      if (!listProcesses().some((process) => process.group === pid)) return name;
    }
  }
  throw new Error(`Could not stop the ${name} in process group ${pid}`);
}

/** Removes a record. The rename comes first, so a kill never leaves a half-deleted record that looks live. */
function retire(record: string, status: "pending" | "running"): boolean {
  try {
    renameSync(`${record}.${status}`, `${record}.done`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  rmSync(`${record}.done`, { recursive: true, force: true });
  return true;
}

function signalGroup(group: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-group, signal);
  } catch (error) {
    // ESRCH: already gone. EPERM: macOS reports this when only zombies are left. The caller checks.
    if (!["ESRCH", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
}

/** Every live process. Elapsed time is used because it does not depend on locale or time zone. */
function listProcesses(): ProcessInfo[] {
  const fields = ["pid", "pgid", "stat", "etime", "command"].flatMap((field) => ["-o", `${field}=`]);
  const output = execFileSync("ps", ["-axww", ...fields], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const now = Date.now();
  const processes: ProcessInfo[] = [];
  for (const line of output.split("\n")) {
    const info = parsePsLine(line, now);
    if (info) processes.push(info);
  }
  return processes;
}

/**
 * Reads one line of `ps -o pid= -o pgid= -o stat= -o etime= -o command=`. Returns undefined for a zombie or a line
 * that is not a process. It splits on spaces instead of using one regular expression, which could take a long time.
 */
export function parsePsLine(line: string, now: number): ProcessInfo | undefined {
  const fields: string[] = [];
  let rest = line.trimStart();
  for (let i = 0; i < 4; i++) {
    const end = rest.search(/\s/);
    if (end < 1) return undefined;
    fields.push(rest.slice(0, end));
    rest = rest.slice(end).trimStart();
  }
  const [pid = "", group = "", stat = "", etime = ""] = fields;
  const time = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(etime);
  if (!/^\d+$/.test(pid) || !/^\d+$/.test(group) || !time || stat.startsWith("Z")) return undefined;
  const [days = 0, hours = 0, minutes = 0, seconds = 0] = time.slice(1, 5).map((part) => Number(part ?? 0));
  const elapsedMs = (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000;
  return { pid: Number(pid), group: Number(group), startedAt: now - elapsedMs, command: rest };
}
