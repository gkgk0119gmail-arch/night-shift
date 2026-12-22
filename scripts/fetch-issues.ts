// Reads the target's open issues from SonarQube Cloud into state/issues.json. Needs no token.
import { parseArgs } from "node:util";
import { writeFileAtomicSync } from "@future-agi/omega-core";
import { cliPath } from "../src/cli-path.ts";
import { scopeProblem } from "../src/scope.ts";
import { fetchOpenIssues, issuePath, sortIssues, type IssueList } from "../src/sonar-issues.ts";
import { loadTargetConfig } from "../src/target-config.ts";
import { TargetRepo } from "../src/target-repo.ts";

try {
  const { values } = parseArgs({
    options: {
      config: { type: "string", default: "night-shift.config.json" },
      out: { type: "string", default: "state/issues.json" },
    },
  });
  const config = loadTargetConfig(cliPath("config", values.config));
  const out = cliPath("out", values.out);
  const repo = new TargetRepo(config.path, config.baseBranch, config.gate !== undefined);
  const issues = await fetchOpenIssues(config.sonarProject);
  const list: IssueList = {
    fetchedAt: new Date().toISOString(),
    ...sortIssues(issues, (path) => scopeProblem(config, path, (file) => [repo.read(file)])),
  };
  writeFileAtomicSync(out, `${JSON.stringify(list, null, 2)}\n`);

  console.log(`${issues.length} open issues: ${list.inScope.length} in scope, ${list.outOfScope.length} out of scope\n`);
  console.log("In scope, simplest first:");
  for (const issue of list.inScope) console.log(`  ${issue.key}  ${issue.rule.padEnd(20)} ${issuePath(issue)}:${issue.line ?? "-"}`);
  console.log("\nOut of scope:");
  for (const [reason, group] of Map.groupBy(list.outOfScope, (item) => item.reason)) console.log(`  ${group.length}  ${reason}`);
  console.log(`\nWrote ${values.out}`);
} catch (error) {
  console.error(`fetch-issues: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
