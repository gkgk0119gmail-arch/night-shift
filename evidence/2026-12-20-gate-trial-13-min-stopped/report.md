# Night Shift report, 2026-12-20

**Fixed 3 of 21 issues tonight; 0 for a person, 18 not finished. A person stopped the night early.**

On duty from 2026-12-20 15:53 to 2026-12-20 16:06 (planned end 2026-12-20 16:17), 13 min:

- Working: 7 min
- Waiting for SonarQube to analyse a fix: 6 min
- Waiting for anything else: 0 min. Waiting is not work, and no overtime is claimed for it.
- Not running at all: 0 min
- Longest unbroken stretch: 13 min

## The moment of the night

At 15:58 SonarQube closed [ariadne3d/ground\_truth\_node\_manager.py:71](https://sonarcloud.io/project/issues?id=gkgk0119gmail-arch_3DOG-night-shift&open=AaKRwZ4OJ7EgO8WEH6Or) on main: the first fix of the night that it confirmed itself.

## Your decisions

None. Enjoy the silence.

## Fixed

- No fix needed a second try.
- "Fixed" means that the tests passed, the Inspector agreed, the pull request passed SonarQube's quality gate, and SonarQube then closed the issue on main.

**A variable assigned to itself** (python:S1656, 1)

- [ariadne3d/ground\_truth\_node\_manager.py:71](https://sonarcloud.io/project/issues?id=gkgk0119gmail-arch_3DOG-night-shift&open=AaKRwZ4OJ7EgO8WEH6Or) `d8786ba` · [PR #1](https://github.com/gkgk0119gmail-arch/3DOG-night-shift/pull/1) · confirmed by SonarQube

**`np.where` used where `np.nonzero` is meant** (python:S6729, 2)

- [ariadne3d/utils.py:45](https://sonarcloud.io/project/issues?id=gkgk0119gmail-arch_3DOG-night-shift&open=AaKRwZ20J7EgO8WEH6Ok) `402fe39` · [PR #2](https://github.com/gkgk0119gmail-arch/3DOG-night-shift/pull/2) · confirmed by SonarQube
- [ariadne3d/utils.py:119](https://sonarcloud.io/project/issues?id=gkgk0119gmail-arch_3DOG-night-shift&open=AaKRwZ20J7EgO8WEH6Ol) `dc1bd08` · [PR #3](https://github.com/gkgk0119gmail-arch/3DOG-night-shift/pull/3) · confirmed by SonarQube

## SonarQube's quality gate

- Passed: 3. Merged: 3. Confirmed closed on main: 3. Still open after the merge: 0.
- Stopped by the gate, after the tests and the Inspector had passed: 0.

## Not fixed

- [ariadne3d/utils.py:120](https://sonarcloud.io/project/issues?id=gkgk0119gmail-arch_3DOG-night-shift&open=AaKRwZ20J7EgO8WEH6Om): not finished, the night was stopped first.
- [ariadne3d/utils.py:121](https://sonarcloud.io/project/issues?id=gkgk0119gmail-arch_3DOG-night-shift&open=AaKRwZ20J7EgO8WEH6On): not finished, the night was stopped first.
- [ariadne3d/node\_manager.py:138](https://sonarcloud.io/project/issues?id=gkgk0119gmail-arch_3DOG-night-shift&open=AaKRwZ4RJ7EgO8WEH6Os): not finished, the night was stopped first.
- [ariadne3d/node\_manager.py:141](https://sonarcloud.io/project/issues?id=gkgk0119gmail-arch_3DOG-night-shift&open=AaKRwZ4RJ7EgO8WEH6Ot): not finished, the night was stopped first.
- [ariadne3d/nets.py:19](https://sonarcloud.io/project/issues?id=gkgk0119gmail-arch_3DOG-night-shift&open=AaKRwZ4KJ7EgO8WEH6Oo): not finished, the night was stopped first.
- [go2\_lab/exploration/dense\_planner.py:42](https://sonarcloud.io/project/issues?id=gkgk0119gmail-arch_3DOG-night-shift&open=AaKRwZ4ZJ7EgO8WEH6Oy): not finished, the night was stopped first.
- [ariadne3d/eval3d.py:73](https://sonarcloud.io/project/issues?id=gkgk0119gmail-arch_3DOG-night-shift&open=AaKRwZ4MJ7EgO8WEH6Oq): not finished, the night was stopped first.
- [ariadne3d/eval3d.py:88](https://sonarcloud.io/project/issues?id=gkgk0119gmail-arch_3DOG-night-shift&open=AaKRwZ4MJ7EgO8WEH6Op): not finished, the night was stopped first.
- [tools/compose\_video.py:35](https://sonarcloud.io/project/issues?id=gkgk0119gmail-arch_3DOG-night-shift&open=AaKRwZ4kJ7EgO8WEH6O9): not finished, the night was stopped first.
- [tools/eval\_exploration.py:79](https://sonarcloud.io/project/issues?id=gkgk0119gmail-arch_3DOG-night-shift&open=AaKRwZ4oJ7EgO8WEH6PG): not finished, the night was stopped first.
- [tools/make\_figures.py:172](https://sonarcloud.io/project/issues?id=gkgk0119gmail-arch_3DOG-night-shift&open=AaKRwZ4jJ7EgO8WEH6O8): not finished, the night was stopped first.
- [tools/make\_figures.py:296](https://sonarcloud.io/project/issues?id=gkgk0119gmail-arch_3DOG-night-shift&open=AaKRwZ4jJ7EgO8WEH6O6): not finished, the night was stopped first.
- [tools/make\_figures.py:298](https://sonarcloud.io/project/issues?id=gkgk0119gmail-arch_3DOG-night-shift&open=AaKRwZ4jJ7EgO8WEH6O7): not finished, the night was stopped first.
- [tools/make\_figures.py:305](https://sonarcloud.io/project/issues?id=gkgk0119gmail-arch_3DOG-night-shift&open=AaKRwZ4jJ7EgO8WEH6O5): not finished, the night was stopped first.
- [tools/map3d\_viewer.py:40](https://sonarcloud.io/project/issues?id=gkgk0119gmail-arch_3DOG-night-shift&open=AaKRwZ4cJ7EgO8WEH6O0): not finished, the night was stopped first.
- [tools/map3d\_viewer.py:53](https://sonarcloud.io/project/issues?id=gkgk0119gmail-arch_3DOG-night-shift&open=AaKRwZ4cJ7EgO8WEH6O1): not finished, the night was stopped first.
- [tools/map3d\_viewer.py:68](https://sonarcloud.io/project/issues?id=gkgk0119gmail-arch_3DOG-night-shift&open=AaKRwZ4cJ7EgO8WEH6Oz): not finished, the night was stopped first.
- [tools/snapshots\_to\_gif.py:21](https://sonarcloud.io/project/issues?id=gkgk0119gmail-arch_3DOG-night-shift&open=AaKRwZ4gJ7EgO8WEH6O4): not finished, the night was stopped first.

## Out of scope

19 issues, never attempted:

- 1 × results/map3d\_viewer\_tilt0.html is not a Python source file
- 2 × run.sh is not a Python source file
- 8 × tools/lidar\_mount\_study.py imports warp, which needs the simulator
- 2 × tools/map3d\_viewer\_template.html is not a Python source file
- 1 × go2\_lab/exploration/ariadne\_planner.py cannot be tested: it needs third\_party/ARiADNE-ROS-Planner, which is not in the repository
- 3 × ariadne3d/driver3d.py cannot be tested: its training loop runs only on a CUDA GPU
- 2 × tools/map3d.py imports pxr, which needs the simulator

## Interruptions and waiting

- No interruptions.
- Waited 6 min in 7 stretches: SonarQube was analysing a pull request or main.
- SonarQube checks: 2, of which 0 failed. 21 issues queued.

## Cost

- At least $0.63 for 7 agent runs, by Tirion's estimate. On a subscription this is usage, not a bill.
- The total is incomplete: part of the cost of 1 run is unknown. Each counted $0.50 extra towards the limit.
- Counted towards the limit: $1.13 of $2.00.

<details>
<summary>The full reason for every verdict</summary>

- **ariadne3d/ground\_truth\_node\_manager.py:71** (AaKRwZ4OJ7EgO8WEH6Or): The useless self-assignment \`current\_index = current\_index\` was deleted rather than suppressed, which resolves S1656. \`current\_index\` is still assigned earlier in the same method (line 53) and is not changed before its later uses, so behavior is the same.
- **ariadne3d/utils.py:45** (AaKRwZ20J7EgO8WEH6Ok): The single-argument np.where call is replaced with np.nonzero, as the rule asks, and no suppression is added. NumPy documents np.where(condition) as equivalent to np.nonzero for array conditions, so the index tuple used on the next line is unchanged.
- **ariadne3d/utils.py:119** (AaKRwZ20J7EgO8WEH6Ol): The flagged single-argument np.where call on line 119 is replaced with np.nonzero, which NumPy documents as equivalent, and the \[0\] indexing is kept, so the result is the same. The issue is fixed rather than suppressed; the similar calls on lines 120-121 are outside this issue's reported line.

</details>

Run 4e522885-3fb2-4e08-8244-7e52272115cf. Built from the log and the saved state, without a model. Rebuild it with `npm run report:gate`.
