// Runs a whole night, or continues one that was killed. Ctrl-C ends it early and still writes the report.
import { spawn } from "node:child_process";
import { parseArgs } from "node:util";
import { cliPath } from "../src/cli-path.ts";
import { runWholeNight } from "../src/whole-night.ts";

try {
  const { values } = parseArgs({
    options: {
      /** The shortest time the night lasts. */
      hours: { type: "string", default: "7" },
      "check-minutes": { type: "string", default: "30" },
      /** In US dollars. */
      "cost-limit": { type: "string", default: "20" },
      config: { type: "string", default: "night-shift.config.json" },
      "state-dir": { type: "string", default: "state" },
      log: { type: "string", default: "logs/night.jsonl" },
      reports: { type: "string", default: "reports" },
      tirion: { type: "string", default: "tirion" },
      /** Used only when the config has a gate. */
      gh: { type: "string", default: "gh" },
      /** Seconds one agent may take. */
      timeout: { type: "string", default: "900" },
    },
  });
  const positive = (name: "hours" | "check-minutes" | "cost-limit" | "timeout") => {
    const value = Number(values[name]);
    if (!Number.isFinite(value) || value <= 0) throw new Error(`--${name} must be a number above 0`);
    return value;
  };
  const options = {
    configPath: cliPath("config", values.config),
    stateDir: cliPath("state-dir", values["state-dir"]),
    logPath: cliPath("log", values.log),
    reportsDir: cliPath("reports", values.reports),
    ...{ hours: positive("hours"), checkMinutes: positive("check-minutes"), costLimitUsd: positive("cost-limit") },
    gh: values.gh,
    agents: { command: values.tirion, timeoutSeconds: Math.ceil(positive("timeout")) },
  };

  const stop = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => stop.abort());
  // Keeps the Mac awake until this process ends, however it ends. A closed lid still puts it to sleep.
  if (process.platform === "darwin") spawn("/usr/bin/caffeinate", ["-is", "-w", String(process.pid)], { stdio: "ignore" }).on("error", () => {}).unref();

  console.log(`Night Shift is on duty. Log: ${values.log}. Ctrl-C ends the night early and still writes the report.`);
  console.log(`Report: ${await runWholeNight({ ...options, signal: stop.signal })}`);
} catch (error) {
  console.error(`night: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
