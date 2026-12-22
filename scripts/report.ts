// Rebuilds the last night's report from the log and the saved state. Calls no model and no network.
import { join } from "node:path";
import { parseArgs } from "node:util";
import { cliPath } from "../src/cli-path.ts";
import { writeReport } from "../src/report.ts";
import { StateFile } from "../src/state-file.ts";
import { loadTargetConfig } from "../src/target-config.ts";

try {
  const { values } = parseArgs({
    options: {
      /** Only for the target's folder in the commands that the report suggests. */
      config: { type: "string", default: "night-shift.config.json" },
      "state-dir": { type: "string", default: "state" },
      log: { type: "string", default: "logs/night.jsonl" },
      reports: { type: "string", default: "reports" },
    },
  });
  const state = new StateFile(join(cliPath("state-dir", values["state-dir"]), "night.json")).load();
  if (!state) throw new Error("There is no saved state");
  const { folder } = loadTargetConfig(cliPath("config", values.config));
  console.log(`Report: ${writeReport(cliPath("reports", values.reports), cliPath("log", values.log), state, folder)}`);
} catch (error) {
  console.error(`report: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
