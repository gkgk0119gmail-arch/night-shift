// Rebuilds the last night's report from the log and the saved state. Calls no model and no network.
import { join } from "node:path";
import { parseArgs } from "node:util";
import { writeReport } from "../src/report.ts";
import { StateFile } from "../src/state-file.ts";

try {
  const { values } = parseArgs({
    options: {
      "state-dir": { type: "string", default: "state" },
      log: { type: "string", default: "logs/night.jsonl" },
      reports: { type: "string", default: "reports" },
    },
  });
  const state = new StateFile(join(values["state-dir"], "night.json")).load();
  if (!state) throw new Error("There is no saved state");
  console.log(`Report: ${writeReport(values.reports, values.log, state)}`);
} catch (error) {
  console.error(`report: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
