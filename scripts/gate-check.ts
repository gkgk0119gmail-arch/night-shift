// Checks everything a night with a gate needs outside this machine, and says what it would be allowed to do. It only reads.
import { parseArgs } from "node:util";
import { cliPath } from "../src/cli-path.ts";
import { GitHub } from "../src/github.ts";
import { scopeProblem } from "../src/scope.ts";
import { SonarGate } from "../src/sonar-gate.ts";
import { fetchOpenIssues, sortIssues } from "../src/sonar-issues.ts";
import { loadTargetConfig } from "../src/target-config.ts";
import { TargetRepo } from "../src/target-repo.ts";

const LABEL_WIDTH = 26;
let failed = 0;

/** Text from outside must not control the terminal. */
const plain = (text: string) => text.replace(/[\p{C}\s]+/gu, " ").trim().slice(0, 400);
const say = (word: string, label: string, text: string) => console.log(`${word.padEnd(4)}  ${label.padEnd(LABEL_WIDTH)}  ${plain(text)}`);

/** `look` returns what it found, or throws what is wrong. */
async function check(label: string, look: () => string | Promise<string>): Promise<void> {
  try {
    say("OK", label, await look());
  } catch (error) {
    failed++;
    say("FAIL", label, error instanceof Error ? error.message : String(error));
  }
}

try {
  const { values } = parseArgs({
    options: {
      config: { type: "string", default: "night-shift.gate.config.json" },
      gh: { type: "string", default: "gh" },
    },
  });
  const config = loadTargetConfig(cliPath("config", values.config));
  if (!config.gate) throw new Error("The config has no gate");
  const { repository } = config.gate;
  const repo = new TargetRepo(config.path, config.baseBranch, true);
  const github = new GitHub(repository, values.gh);
  const sonar = new SonarGate(config.sonarProject);
  const refuse = (problem: string | undefined, fine: string): string => {
    if (problem !== undefined) throw new Error(problem);
    return fine;
  };

  await check("gh sign-in", () => `signed in as ${github.login()}`);
  await check("origin of the clone", () => refuse(repo.originProblem(repository), `The clone belongs to ${repository}`));
  await check("repository on GitHub", () => refuse(github.problem(), `${repository} is public, its default branch is main, and this account may push`));
  let main: string | undefined;
  await check("main on GitHub", () => {
    main = repo.remoteMain();
    if (main === undefined) throw new Error("There is no branch main");
    return main;
  });
  await check("SonarQube Cloud project", async () => {
    const { visibility, analysisDate } = await sonar.component();
    return refuse(visibility === "public" ? undefined : `${config.sonarProject} is ${visibility}, not public`, `${config.sonarProject} is public, last analysed ${analysisDate ?? "never"}`);
  });
  await check("last analysis of main", async () => {
    const [last] = await sonar.mainRevisions();
    if (last === undefined) throw new Error("main has not been analysed yet");
    if (last !== main) throw new Error(`It is about commit ${last}, not about main as it is now`);
    return `It is about main as it is now, ${last.slice(0, 7)}`;
  });
  await check("open issues", async () => {
    const issues = await fetchOpenIssues(config.sonarProject);
    const { inScope, outOfScope } = sortIssues(issues, (path) => scopeProblem(config, path, (file) => [repo.read(file)]));
    return `${issues.length} open, ${inScope.length} in scope, ${outOfScope.length} out of scope`;
  });

  console.log("");
  if (failed > 0) {
    console.log(`${failed} of the checks failed. Nothing was changed.`);
    process.exitCode = 1;
  } else {
    console.log(`A night would be allowed to do this in ${repository}, and nothing else on GitHub:`);
    console.log("  - push branches named night/<issue key>");
    console.log("  - open pull requests from them to main, and update the text of its own");
    console.log("  - merge its own pull request, only at the commit that passed SonarQube's quality gate with no new issue");
    console.log("  - comment on and close its own pull request when the fix and its retry failed");
    console.log("It never pushes to main and deletes no branch. This check changed nothing.");
  }
} catch (error) {
  console.error(`gate:check: ${error instanceof Error ? plain(error.message) : String(error)}`);
  process.exitCode = 1;
}
