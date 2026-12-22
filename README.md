# Night Shift

Night Shift fixes SonarQube Cloud issues in a Python repository overnight, one at a time, with one agent that writes the fix and another that tries to reject it. In the morning it leaves local branches and a report, or, with the SonarQube gate switched on, pull requests that were merged only after SonarQube Cloud passed them.

## Two agents

| | Fixer | Inspector |
|---|---|---|
| Job | Makes the smallest change that resolves one issue | Says passed or rejected, with a reason |
| Tirion mode | `build`, access `workspace` | `ask`, access `manual` |
| May read files | Yes | Yes |
| May change files | Yes, in its own git worktree | No. If a file changed anyway, its verdict does not count |
| Shell, git, GitHub, subagents | No | No |

Everything else is plain code: the queue, the tests, the commits, the log, the report. Plain code also rejects a fix that touches a test, touches a file out of scope, or adds a comment such as `NOSONAR`. The Inspector is asked only after the tests pass.

```mermaid
flowchart LR
  S[SonarQube Cloud] -->|open issues| P[pick]
  P --> F[fix: Fixer]
  F --> T[tests and change check]
  T --> I[inspect: Inspector]
  I --> R[record]
  T -->|failed| R
  R -->|rejected once| P
  R -->|rejected twice| H[a person]
  R -->|passed| C[night/combined]
  C -->|clash: one rework| P
  C -->|rework failed| H
```

With the gate, a passed fix does not go to `night/combined`. It goes through a pull request:

```mermaid
flowchart LR
  I[inspect: passed] --> U[push night/ branch, open pull request]
  U --> G{SonarQube Cloud: quality gate and new issues}
  G -->|failed once: findings| F[fix: Fixer]
  G -->|failed twice| X[close pull request] --> H[a person]
  G -->|passed| M[merge]
  M --> N{SonarQube Cloud: issue closed on main?}
  N -->|yes| D[fixed and confirmed]
  N -->|no| H
```

- Each fix is one commit on its own branch, `night/<issue key>`.
- Passed fixes are joined on `night/combined`, and the tests run again after each one.
- A passed fix that clashes there gets one rework on top of `night/combined`, on its own branch `night/<issue key>.rework`. The first branch stays as it is.
- If the Fixer finds nothing left to change in a rework, the Inspector checks whether a neighbouring fix already resolved the issue.

## Pull the plug

```sh
npm ci
npm run crash-demo
```

This needs Node 22.18 or newer, git, and no account. It uses a temporary repository and a fake agent, so no model runs. It has been run on macOS and Linux.

The demo kills Night Shift with `SIGKILL` while the Fixer is editing, and then starts it again:

1. The Fixer survives the kill and keeps editing as an orphan.
2. The restart finds the orphan and stops it.
3. It resets the half-edited worktree.
4. It continues from the `fix` step under the same run ID. The finished `pick` step does not run again.
5. There is one commit, one recorded result, and `main` is untouched.

It works because Omega reports a checkpoint after every step, and Night Shift writes it to disk by writing a temporary file and renaming it. Every step is safe to repeat. The tests go further: they kill the process after every file change and every external command, for a single issue, a whole night and a rework, and check the result each time.

## Run a real night on your own repository

You need:

- [Tirion](#ai-tools-used) on your `PATH`, signed in. Check with `tirion auth status`.
- A public project on SonarQube Cloud. Night Shift reads its issues without a token.
- A Python repository whose main branch is called `main`, with tests.

Then:

1. Run `npm ci`.
2. Clone your repository into `targets/`.
3. Edit `night-shift.config.json`:
   - `sonarProject`: the project key on SonarQube Cloud.
   - `path`: the folder of your clone.
   - `baseBranch`: where fixes start. It is created from `main` if it is missing. Your tests must be committed on it.
   - `testCommand`: the program and its arguments.
   - `tests`: each file the agents may change, with the test file that covers it. Other files are out of scope.
   - `outOfScope` and `excludedImports`: what cannot be tested on this machine, and why.
4. Run `npm run fetch-issues` to see what is in scope. No agent runs.
5. Run `npm run night -- --hours 7 --cost-limit 20`.

### With the SonarQube gate

Nothing merges until SonarQube Cloud passes it. You also need:

- A public GitHub repository that Night Shift may write to. Use a practice copy, not your main project.
- The `gh` CLI, signed in to an account that may push there. Check with `gh auth status`.
- SonarQube Cloud connected to that repository, with automatic analysis on. `main` must have been analysed once.

Then:

1. Clone the repository into `targets/`. Its `origin` must be that repository. Your tests must be on `main`.
2. Edit `night-shift.gate.config.json`. It is like the other config, with `"gate": { "repository": "owner/name" }` and without `baseBranch`.
3. Run `npm run gate:check`. It only reads. It checks the sign-in, the origin, the repository and the last analysis, and prints what a night may do.
4. Run `npm run night:gate`. Add `-- --hours 7 --cost-limit 20` to change the limits.

It works on one issue at a time, and waits for SonarQube Cloud before and after each merge. The next fix starts from the new `main`. State, log and reports are in `gate/`. `npm run log:gate` and `npm run report:gate` read them.

`state/` belongs to one target. For another target, pass another `--state-dir`.

| Command | What it does |
|---|---|
| `npm run night` | Runs a night, or continues one that was killed. Ctrl-C ends it early and still writes the report |
| `npm run log` | Prints the log in aligned lines. `npm run log -- --follow` follows a running night |
| `npm run report` | Builds the last night's report again from the log and the saved state, without a model |
| `npm run gate:check` | Checks what a night with the gate needs. It changes nothing |
| `npm run night:gate` | Runs a night with the gate, or continues one that was killed |
| `npm run dry-run` | Handles one fake issue with a fake agent |
| `npm test` | Runs all tests with a fake agent, a fake clock, a fake GitHub and a fake SonarQube Cloud. Needs git 2.38 or newer, for `git merge-tree --write-tree` in the fake GitHub. The kill tests make it slow: it can take more than half an hour |

## The first real night

From 2026-12-19 22:44 to 2026-12-20 05:44, Korean time, on a robot exploration project. Most of it was waiting.

| | |
|---|---|
| On duty | 7 h 0 min, without a break |
| Working | 21 min |
| Waiting | 6 h 39 min, with 14 checks of SonarQube Cloud. No new issue came |
| Fixed | 19 of 20 issues. 7 of the 19 needed a second try |
| For a person | 1. The fix passed the tests, and the Inspector rejected it |
| On `night/combined` | 15 fixes: 14 of the 19, and 1 from a trial run earlier that evening |
| Left out of it | 5 good fixes that clashed with neighbouring lines |
| Never attempted | 19 issues in files that cannot be tested without a simulator or a GPU, or that are not Python |
| Agent runs | 48 |
| Cost | At least $7.44, by Tirion's estimate. The cost of 6 runs is only partly known |

"Fixed" means that the tests pass and the Inspector agreed. SonarQube Cloud has not analysed these fixes, because they were not pushed.

The log lines and the report of that night are in [evidence/2026-12-20](evidence/2026-12-20), unchanged. The report has the old layout. The rework, the new report layout and `npm run log` were built after that night, because of what it showed.

## The first real trial of the gate

This was a 13-minute trial, not a night. It ran on 2026-12-20 from 15:53 to 16:06, Korean time, on a public [practice copy](https://github.com/gkgk0119gmail-arch/3DOG-night-shift) of the same project. A person stopped it on purpose after the third fix.

Three real pull requests were opened, passed the quality gate and were merged. SonarQube Cloud then closed each issue on `main` as fixed.

| Pull request | Issue | Opened | Gate passed | Merged | Issue closed on `main` |
|---|---|---|---|---|---|
| [#1](https://github.com/gkgk0119gmail-arch/3DOG-night-shift/pull/1) | `ariadne3d/ground_truth_node_manager.py:71`, python:S1656 | 15:56:12 | 15:57:17, after 65 s | 15:57:20 | 15:58:25, after 65 s |
| [#2](https://github.com/gkgk0119gmail-arch/3DOG-night-shift/pull/2) | `ariadne3d/utils.py:45`, python:S6729 | 16:00:12 | 16:01:17, after 65 s | 16:01:20 | 16:02:25, after 64 s |
| [#3](https://github.com/gkgk0119gmail-arch/3DOG-night-shift/pull/3) | `ariadne3d/utils.py:119`, python:S6729 | 16:03:22 | 16:04:26, after 64 s | 16:04:30 | 16:05:34, after 64 s |

The times are when Night Shift logged each step. It asks SonarQube Cloud about once a minute, so the analyses themselves may have been faster.

- Working: 7 min. Waiting for SonarQube Cloud: 6 min.
- 7 agent runs, at least $0.63 by Tirion's estimate. The cost of 1 run is only partly known.
- No fix was rejected, and there was no outage.
- A fourth fix was committed locally when the trial was stopped. It was not pushed.

The log and the report are in [evidence/2026-12-20-gate-trial-13-min-stopped](evidence/2026-12-20-gate-trial-13-min-stopped), unchanged. The report calls the trial a night, because it uses the same template.

## The first real night with the gate

From 2026-12-21 02:01 to 08:39, Korean time, on the same [practice copy](https://github.com/gkgk0119gmail-arch/3DOG-night-shift). It ran 6 h 37 min without a break. A person stopped it on purpose with one Ctrl-C after the six hours; the log records it as stopped by a person before the planned end.

- 17 of 18 issues were fixed, through pull requests [#4](https://github.com/gkgk0119gmail-arch/3DOG-night-shift/pull/4) to [#21](https://github.com/gkgk0119gmail-arch/3DOG-night-shift/pull/21). Each passed the quality gate, was merged, and was then confirmed closed on `main` by SonarQube Cloud.
- Working: 15 min. Waiting for SonarQube Cloud to analyse a fix: 36 min. Waiting with nothing to do: 5 h 46 min.
- 38 agent runs, at least $5.44 by Tirion's estimate. The cost of 11 runs is only partly known.

The moment of the night: [PR #10](https://github.com/gkgk0119gmail-arch/3DOG-night-shift/pull/10), for `ariadne3d/eval3d.py:73`, passed the tests and the Inspector, but the quality gate failed it for new path traversal issues (pythonsecurity:S8707). It was the second try for that issue, so the pull request was closed without merging and the issue went to a person. Two minutes later, [PR #11](https://github.com/gkgk0119gmail-arch/3DOG-night-shift/pull/11), for `ariadne3d/eval3d.py:88`, failed the gate once. The Fixer got SonarQube's findings, pushed a new commit to the same pull request, and it passed on the second try.

On 2026-12-22, SonarQube Cloud's public API showed the issue of PR #10 (`AaKRwZ4MJ7EgO8WEH6Oq`) as closed and fixed on `main`, since 2026-12-21 02:23 Korean time, a few seconds after PR #11 was merged. PR #11 changed the same file. The report of the night still lists it for a person, because Night Shift did not check that issue again.

The log and the report are in [evidence/2026-12-21-gate-night](evidence/2026-12-21-gate-night), unchanged.

The logs of all three real runs are also together in [runs/](runs).

## Safety limits

- Without the gate, Night Shift pushes nothing. It commits only on branches under `night/`, in separate worktrees.
- It stops an attempt if the target's `main` moved while the Fixer ran.
- A rejected fix gets one retry, a clashing fix gets one rework. After that a person decides.
- One agent run may take 15 minutes (`--timeout`).
- No agent starts once the cost limit is reached. A run with an unknown cost counts $0.50 extra.
- Agents and tests get only `PATH`, `HOME`, the temporary folder and `USER` from the environment, so API keys in it do not reach them.
- Only one Night Shift can run at a time on the same state folder.
- After a restart, it stops only processes that it can prove it started. It reports the others.
- It does not touch a `night/` branch that holds someone else's commits.

With the gate, also:

- It writes to one repository, the one named in the config. It refuses to start if the clone's `origin` is another one, or if the repository is not public.
- It pushes only `night/<issue key>` branches. A retry replaces its own commit there, and only if the branch still holds that commit. It never pushes to `main` and deletes no branch.
- It merges only a pull request that it opened. The merge request names the exact commit that SonarQube Cloud passed, so GitHub refuses it if the branch has moved.
- A new issue stops the merge even if the quality gate passes.
- A fix counts as fixed only after SonarQube Cloud has analysed `main` and closed the issue.
- Plain code does all GitHub work through `git` and `gh`. Night Shift never reads, logs or stores a token.
- Texts from SonarQube and the agents go to GitHub as JSON, and appear in a pull request only inside code blocks.
- An outage or a late analysis costs no retry. The night waits and asks again.

## Known limits

- The rework has been tested only with the fake agent. No real night has used it yet.
- **The gate is only partly proven.** The night of 2026-12-21 proved for real a failed gate with new issues, a retry on the same pull request, and closing a pull request. These cases have been tested only with a fake GitHub and a fake SonarQube Cloud: an issue that stays open after the merge, a late analysis, an outage, and a kill while a pull request is under way.
- With the gate, fixes are merged without a person looking at them first.
- Merged `night/` branches stay on GitHub, because Night Shift deletes none.
- The tests run code that the Fixer wrote, as your user and with network access. That code is checked for scope and suppressions before the tests run, but not for intent. The agents cannot run `gh`, but such code could.
- With the gate, one pull request that is never analysed holds up the rest of the night.
- It changes only Python files, and only files that you list with a test.
- The tests and the Inspector can both miss a mistake. Review the branch before you push it.
- The cost is an estimate. The limit is checked before each agent starts, so the last run can go over it.
- The log says that the Fixer changed nothing, but not why. That happened in all 7 fixes that needed a second try.
- An issue that went to a person is not tried again on a later night.
- Recovery needs a `ps` that shows the arguments of a process. Some sandboxes block it. Night Shift then cannot prove that an orphan is its own, so it leaves the process alone and hands the issue to a person. The crash demo fails there.
- A Mac with a closed lid still sleeps. The report shows such a gap as lost time.

## AI tools used

- **Tirion** was the main build tool and wrote the code. It also runs both agents, through `tirion --prompt`.
- **Omega** (`@future-agi/omega-core`) runs the agents: its workflow runner gives the steps and checkpoints, and its supervisor starts the agents as subagents.
- **SonarQube Cloud** supplies the issues, and checks this repository once it is published there.
- **Claude** was used for planning and for reviewing. The agents also use a Claude plan, through Tirion.

This repository's own SonarQube Cloud project is [gkgk0119gmail-arch_night-shift](https://sonarcloud.io/project/overview?id=gkgk0119gmail-arch_night-shift).

The original plan is in [PLAN.md](PLAN.md), translated from Korean.

## License

MIT. See [LICENSE](LICENSE).
