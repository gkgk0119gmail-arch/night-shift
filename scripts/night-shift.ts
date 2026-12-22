// Runs Night Shift for one issue, or continues a run that was killed.
import { parseArgs } from "node:util";
import { cliPath } from "../src/cli-path.ts";
import { runNight } from "../src/run-night.ts";
import { loadIssues } from "../src/sonar-issues.ts";

try {
  const { values } = parseArgs({
    options: {
      config: { type: "string", default: "night-shift.config.json" },
      /** The file `npm run fetch-issues` wrote. Its in-scope issues are added to the queue. */
      issues: { type: "string" },
      "state-dir": { type: "string", default: "state" },
      log: { type: "string", default: "logs/night.jsonl" },
      tirion: { type: "string", default: "tirion" },
      /** Seconds one agent may take. */
      timeout: { type: "string", default: "900" },
    },
  });
  const timeoutSeconds = Number(values.timeout);
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1) throw new Error("--timeout must be a whole number of seconds");
  const item = await runNight({
    configPath: cliPath("config", values.config),
    stateDir: cliPath("state-dir", values["state-dir"]),
    logPath: cliPath("log", values.log),
    issues: values.issues === undefined ? [] : loadIssues(cliPath("issues", values.issues)),
    agents: { command: values.tirion, timeoutSeconds },
  });
  console.log(item ? `${item.issue.key}: ${item.status}` : "No issue left");
} catch (error) {
  console.error(`night-shift: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
