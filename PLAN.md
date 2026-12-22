# Night Shift plan: the overnight technical-debt crew

> This is the original plan, written before the build, translated from Korean. Its content and structure are unchanged.

Deadline: 2026-12-24 03:29 KST (12/23 23:59 IST)

## 1. What to build

Two agents that fix SonarQube issues one at a time through the night, verify them, and leave a morning report.

- **Fixer**: takes one issue and fixes it on a separate branch. The actual code change runs through `tirion --prompt`.
- **Inspector**: verifies the Fixer's change with the tests and the SonarQube results, decides passed or rejected, and writes the morning report at the end.

Issue collection, the queue, the log and checkpoint saving are built as plain code, not as agents.

## 2. Repositories

- **Submission repository** (`night-shift`, public, open-source license): the code of this project. Created new during the contest. Its main must pass the contest's quality gate.
- **Target repository**: `gkgk0119gmail-arch/3DOG_Go2-exploration` (Python, autonomous robot exploration). Never push to the original. Keep a clone in `targets/3dog` (excluded from git) and fix only on separate branches inside it.
  - This repository has no tests. Before fixing anything, first write tests that pin down the current behaviour.
  - Limit the scope of fixes to files that can be verified without the robot simulator. Files that use `isaaclab`, `isaacsim`, `omni`, `pxr`, `carb` or `warp` are excluded and handed over as "needs a person".

## 3. How one issue is handled

1. `pick`: choose the next issue from the queue.
2. `fix`: the Fixer fixes it on the `night/<issue key>` branch.
3. `inspect`: the Inspector checks the tests and the analysis results.
4. `record`: the result is written to the log and the state file.

A rejected fix is retried only once; if it fails again, it is handed over as "needs a person".

Both agents run `tirion --prompt` as subagents through Omega's `SubagentSupervisor` and `createShellSubagentProfile`. The model is the plan signed in to Tirion; no separate API key is used. The Inspector runs read-only (`--mode ask`), and the tests and the change-scope check are done in plain code.

## 4. Recovery after a forced kill

- Pass an `onEvent` save function to Omega's `AgentWorkflowRunner` and save the checkpoint to a file on every `workflow.checkpointed` event. Write to a temporary file and then rename it, so that the previous file survives a kill during the save.
- On start, if there is a checkpoint, continue with `runner.resume(workflow, input, { checkpoint })`.
- The step that was running at the moment of the kill runs again. First check by issue key whether a finished commit already exists, to prevent duplicate work.
- Steps in the same superstep run again together, so put only one step in each superstep.
- The `omega workflow run` command alone does not give crash recovery. Run it directly in the way described above.

## 5. Safety measures

- Never commit or push directly to the target repository's main.
- Set a time limit per issue (`--timeout`) and a cost limit for the whole night.
- Take keys and tokens only from environment variables, and never commit `.env`.
- Do not install packages from the `@omega` scope. The official packages are `@future-agi/omega*`.

## 6. Log and morning report

The log (`logs/night.jsonl`) has one event per line: time, run ID, issue key, agent, step, result, cost.
Start, end, interruption and resume are logged too. People do not edit the log.

Order of the morning report (`reports/YYYY-MM-DD.md`):
1. One-line summary
2. What was fixed (branch links)
3. What failed, and why
4. What a person must decide
5. Interruptions and resumes, total cost

## 7. Schedule

| Date | Done when |
|---|---|
| 12/19 | Installation, the 2 repositories, SonarQube connected, prompt 1 done |
| 12/20 | One issue handled from start to finish |
| 12/21 | Forced-kill test passes, 1-hour trial run |
| 12/22 night | Unattended run of 6 hours or more (hands off, Mac sleep turned off) |
| 12/23 | Video, README, feedback form, submission |

If it is ready on the night of 12/21, run it that night first to win a day.

## 8. Prompts to give Tirion

Give them one at a time; check the result and commit before moving to the next.

**Prompt 1: skeleton**
> /build Read PLAN.md. Set up the TypeScript project structure for this plan using @future-agi/omega-core and @future-agi/omega-sdk. Never install anything from the @omega npm scope. Check the installed packages' real types before using any API. Implement only the issue queue, the state file and the JSONL logger, with unit tests. Do not build the agents yet. Run the tests and show me the result.

**Prompt 2: handling one issue**
> /build Read PLAN.md sections 3 and 5. Implement the Fixer and Inspector agents and the pick, fix, inspect, record workflow for a single issue. Fixer must call `tirion --prompt` with --cd, --timeout and --format result-json in a separate git worktree. Never touch the target repo's main branch. Add a dry-run mode with a fake issue and test it.

**Prompt 3: crash recovery**
> /build Read PLAN.md section 4. Add file checkpoints and resume with AgentWorkflowRunner. Write an automated test that kills the process with SIGKILL during the fix step, restarts it, and proves that finished steps do not run again and no duplicate commit is created.

**Prompt 4: overnight run and report**
> /build Read PLAN.md sections 5 and 6. Add the overnight loop with a minimum run time, a total cost limit and graceful shutdown, then the morning report. The report must state failures honestly and use only data from the log. Add a one-command start script.

**Prompt 5: submission prep**
> /build Write an English README: what the agents do, architecture, how to run, how to run the pull-the-plug test, and the AI tools used. State that Tirion was the main build tool and that Claude was used for planning. Then fix any SonarQube issues on main without changing the quality gate.

## 9. Submission checklist

- [ ] Public repository, license, README (naming the AI tools used)
- [ ] SonarQube Cloud link, main passes the quality gate
- [ ] Log of an unattended run of 6 hours or more in a row
- [ ] Video of 3 minutes or less: building with Tirion, the agents at work, the forced-kill test
- [ ] Tirion and Omega feedback form
- [ ] (Optional) Post on X and LinkedIn: mention Night Shift, tag Sonar, Future AGI and WeMakeDevs
