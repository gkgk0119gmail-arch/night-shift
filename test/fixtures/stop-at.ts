// Preloaded into a real Night Shift process (`node --import`) to stop it at an exact point.
// NIGHT_SHIFT_STOP is one of:
//   log:<step>  block just before that step writes its log line, and create NIGHT_SHIFT_MARKER
//   clear       SIGKILL just before the checkpoint is cleared
//   after:<n>   SIGKILL right after the nth file change or external command; without a kill, the
//               number of those is written to NIGHT_SHIFT_MARKER on exit
//   gate:<n>:<k>  the same, but it counts only from the kth passed inspection until the night has nothing left to do,
//                 and skips what only reads: a kill after it finds the same files as a kill before it
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const [kind, value, inspection] = (process.env["NIGHT_SHIFT_STOP"] ?? "").split(":");
const marker = process.env["NIGHT_SHIFT_MARKER"] ?? "";
const { writeFileSync } = fs;
const CHANGES = ["fetch", "push", "reset", "clean", "add", "commit", "worktree", "branch"];
/** Whether a call can leave something behind, on this machine or on GitHub. */
const changes = (name: string, [target, args]: readonly unknown[]) => {
  if (name === "mkdirSync") return !fs.existsSync(String(target));
  if (name !== "execFileSync") return true;
  const words = args as readonly string[];
  return words[0] === "api" ? !words.includes("GET") : words.some((word) => CHANGES.includes(word));
};
const die = () => process.kill(process.pid, "SIGKILL");

if (kind === "after" || kind === "gate") {
  let count = 0;
  let inspections = 0;
  let counting = kind === "after";
  const patch = (module: object, names: string[]) => {
    const functions = module as Record<string, (...args: unknown[]) => unknown>;
    for (const name of names) {
      const original = functions[name]!;
      functions[name] = (...args) => {
        const counted = kind === "after" || changes(name, args);
        const result = original(...args);
        const text = kind === "gate" && name === "writeFileSync" ? String(args[1]) : "";
        if (text.includes('"step":"inspect","result":"passed"') && ++inspections === Number(inspection)) counting = true;
        if (text.includes('"event":"night_ended"') || (text.includes('"event":"wait_started"') && text.includes('"reason":"watch"'))) counting = false;
        if (counting && counted && ++count === Number(value)) die();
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
