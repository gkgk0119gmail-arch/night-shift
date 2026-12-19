// Saves ever-changing large states until killed. Usage: node save-forever.ts <state file>
import { StateFile } from "../../src/state-file.ts";
import { issue } from "../helpers.ts";

const file = new StateFile(process.argv[2]!);
const queue = Array.from({ length: 5000 }, (_, i) => ({ issue: issue(`K${i}`), status: "pending" as const, rejections: 0 }));

for (let n = 0; ; n++) {
  file.save({ version: 1, runId: `save-${n}`, startedAt: "2026-12-22T13:00:00.000Z", queue });
  if (n === 0) process.stdout.write("saving\n");
}
