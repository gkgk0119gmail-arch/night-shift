// Prints the log in plain, aligned lines. It only reads. With --follow it keeps printing what a running night adds.
import { existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { cliPath } from "../src/cli-path.ts";
import { AppendedLines, DEFAULT_WIDTH, formatLogLine, logHeader } from "../src/log-view.ts";

const POLL_MS = 500;

// `npm run log | head` closes the pipe early, which is fine.
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EPIPE") process.exit(0);
  throw error;
});

try {
  const { values } = parseArgs({
    options: {
      log: { type: "string", default: "logs/night.jsonl" },
      follow: { type: "boolean", default: false },
    },
  });
  const log = cliPath("log", values.log);
  if (!values.follow && !existsSync(log)) throw new Error(`There is no log at ${values.log}`);
  const width = process.stdout.columns ?? DEFAULT_WIDTH;
  const lines = new AppendedLines(log);
  const print = () => {
    for (const line of lines.next()) console.log(formatLogLine(line, width));
  };

  console.log(logHeader(width));
  print();
  while (values.follow) {
    await sleep(POLL_MS);
    print();
  }
  if (lines.rest() !== "") console.log(formatLogLine(lines.rest(), width));
} catch (error) {
  console.error(`log: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
