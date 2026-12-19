// Preloaded into a real Night Shift process (`node --import`) to stop it at an exact point.
// NIGHT_SHIFT_STOP is one of:
//   log:<step>  block just before that step writes its log line, and create NIGHT_SHIFT_MARKER
//   clear       SIGKILL just before the checkpoint is cleared
//   after:<n>   SIGKILL right after the nth file change or external command; without a kill, the
//               number of those is written to NIGHT_SHIFT_MARKER on exit
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const [kind, value] = (process.env["NIGHT_SHIFT_STOP"] ?? "").split(":");
const marker = process.env["NIGHT_SHIFT_MARKER"] ?? "";
const { writeFileSync } = fs;
const die = () => process.kill(process.pid, "SIGKILL");

if (kind === "after") {
  let count = 0;
  const patch = (module: object, names: string[]) => {
    const functions = module as Record<string, (...args: unknown[]) => unknown>;
    for (const name of names) {
      const original = functions[name]!;
      functions[name] = (...args) => {
        const result = original(...args);
        if (++count === Number(value)) die();
        return result;
      };
    }
  };
  patch(fs, ["mkdirSync", "renameSync", "rmSync", "writeFileSync"]);
  patch(childProcess, ["execFileSync"]);
  syncBuiltinESMExports(); // Omega and Night Shift load after this and see the patched functions.
  process.on("exit", () => writeFileSync(marker, String(count)));
} else {
  const { NightLog } = await import("../../src/night-log.ts");
  const { CheckpointFile } = await import("../../src/checkpoint-file.ts");
  const write = NightLog.prototype.write;
  NightLog.prototype.write = function (event) {
    if (kind === "log" && event.event === "step" && event.step === value) {
      writeFileSync(marker, "");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    }
    return write.call(this, event);
  };
  if (kind === "clear") CheckpointFile.prototype.clear = die;
}
