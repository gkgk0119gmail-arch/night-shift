#!/usr/bin/env node
// Stands in for `tirion` in tests and the dry run. It calls no model. Beside this file, scenario.json
// holds the replies for each role in order, and calls.jsonl records every call.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);

if (args[0] === "sessions" && args[1] === "show" && args[3] === "--json") {
  const complete = args[2] !== "sess_unpriced";
  const metadata = {
    cost: { estimated_usd_micros: complete ? 120_000 : 50_000 },
    provider_call_pricing: { status: complete ? "complete" : "unknown" },
  };
  console.log(JSON.stringify({ command: "sessions.show", data: { metadata } }));
  process.exit(0);
}

// The flags Night Shift uses, as `tirion --help` lists them. Any other flag is a usage error, as in tirion.
const WITH_VALUE = [
  "--prompt", "--format", "--cd", "--timeout", "--mode", "--access",
  "--prompt-permission-mode", "--shell-sandbox", "--allow-tool", "--deny-tool",
];
const SWITCHES = ["--quiet", "--no-subagents", "--no-memory-auto-save"];
const options = {};
for (let i = 0; i < args.length; i++) {
  const flag = args[i];
  if (WITH_VALUE.includes(flag) && i + 1 < args.length) (options[flag] ??= []).push(args[++i]);
  else if (SWITCHES.includes(flag)) options[flag] = [];
  else {
    console.error(`error: unexpected argument '${flag}'`);
    process.exit(2);
  }
}

const role = options["--mode"]?.[0] === "ask" ? "inspector" : "fixer";
const callsPath = join(here, "calls.jsonl");
const earlier = existsSync(callsPath) ? readFileSync(callsPath, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
const call = { pid: process.pid, role, options, cwd: process.cwd(), prompt: readFileSync(0, "utf8"), env: Object.keys(process.env) };
appendFileSync(callsPath, `${JSON.stringify(call)}\n`);

const replies = JSON.parse(readFileSync(join(here, "scenario.json"), "utf8"))[role];
const reply = replies[earlier.filter((other) => other.role === role).length];
if (!reply) {
  console.error(`fake tirion: no reply left for ${role}`);
  process.exit(1);
}
// A slow reply works for a while first. A slow Fixer keeps editing the worktree, one line at a time.
for (const end = Date.now() + (reply.slowMs ?? 0); Date.now() < end; await sleep(100)) {
  if (role === "fixer") appendFileSync(join(options["--cd"][0], "src/calc.py"), "# half-finished edit\n");
}
for (const [path, contents] of Object.entries(reply.files ?? {})) {
  const file = join(options["--cd"][0], path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, contents);
}
const failed = reply.failure !== undefined;
console.log(JSON.stringify({
  schema_version: 1,
  session_id: reply.unpriced ? "sess_unpriced" : "sess_fake",
  exit_code: failed ? 1 : 0,
  exit_classification: reply.failure ?? "success",
  // As in the real tirion, a run that never reached a model has no final text and no model steps.
  ...(reply.error ? { error: reply.error, model_steps: 0 } : { final_text: reply.text ?? "Done.", model_steps: 1 }),
}));
process.exitCode = failed ? 1 : 0;
