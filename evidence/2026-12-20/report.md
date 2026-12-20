# Night Shift report, 2026-12-20

**Fixed 19 of 20 issues tonight; 1 for a person, 0 not finished. The night ran to its planned end.**

On duty from 2026-12-19 22:44 to 2026-12-20 05:44 (planned end 2026-12-20 05:44), 7 h 0 min:

- Working: 21 min
- Waiting: 6 h 39 min. Waiting is not work, and no overtime is claimed for it.
- Not running at all: 0 min
- Longest unbroken stretch: 7 h 0 min

SonarQube has **not** re-analysed these fixes, because nothing was pushed. "Fixed" means the target's tests pass and the Inspector agreed.

## Fixed

| Issue | File | Rule | Branch | Commit | Inspector |
|---|---|---|---|---|---|
| AaKNuDvMgDY9Fuzkhcua (earlier run) | ariadne3d/ground\_truth\_node\_manager.py:71 | python:S1656 | night/AaKNuDvMgDY9Fuzkhcua | 62e6ca2 | The fix deletes the no-op \`current\_index = current\_index\` statement, which resolves the S1656 issue without any suppression. \`current\_index\` is still assigned as a local at line 53 before all of its later uses, so behavior is unchanged. |
| AaKNuDtvgDY9FuzkhcuT | ariadne3d/utils.py:45 | python:S6729 | night/AaKNuDtvgDY9FuzkhcuT | 3fc4474 | Single-argument np.where(condition) is documented as equivalent to np.nonzero(condition), so the returned index tuple and the later indexing are unchanged. The flagged call is replaced as the rule asks, with no suppression. |
| AaKNuDtvgDY9FuzkhcuU | ariadne3d/utils.py:119 | python:S6729 | night/AaKNuDtvgDY9FuzkhcuU | 615943a | Line 119, the line flagged by the issue, now calls np.nonzero instead of the condition-only np.where, which Nu … quivalent, so the resulting indices are unchanged. The fix is a real code change with no suppression; the similar np.where calls on the next two lines are outside this issue's reported line. |
| AaKNuDtvgDY9FuzkhcuV | ariadne3d/utils.py:120 | python:S6729 | night/AaKNuDtvgDY9FuzkhcuV | 1fcffa9 | The flagged call on line 120 now uses np.nonzero, which is what the rule asks for, and np.where with only a condition is equivalent to np.nonzero, so the \[0\] indexing returns the same indices. Nothing is suppressed; the similar np.where calls on adjacent lines are outside this issue. |
| AaKNuDtvgDY9FuzkhcuW | ariadne3d/utils.py:121 | python:S6729 | night/AaKNuDtvgDY9FuzkhcuW | 6068f02 | The flagged call on line 121 now uses np.nonzero on the same condition, which is exactly what single-argument np.where does, so the \[0\] result is identical and nothing is suppressed. The similar np.where calls on lines 119 and 120 are unchanged, but they fall outside this line-specific issue. |
| AaKNuDvOgDY9Fuzkhcub | ariadne3d/node\_manager.py:138 | python:S3984 | night/AaKNuDvOgDY9Fuzkhcub | fed546a | The flagged statement on line 138 only built a Warning object and discarded it, so deleting it resolves the issue without suppression and leaves the print and the \`\[\], 1e8\` return unchanged. The similar statement for the destination check, now on line 140, is outside this issue's reported line. |
| AaKNuDvOgDY9Fuzkhcuc | ariadne3d/node\_manager.py:141 | python:S3984 | night/AaKNuDvOgDY9Fuzkhcuc | ebf3d0a | The flagged statement on line 141 only created a built-in Warning object and discarded it, so removing it resolves the issue, and the early return of \[\], 1e8 is unchanged. Nothing is suppressed; the similar unused Warning on line 138 is outside this issue's reported line. |
| AaKNuDvJgDY9FuzkhcuX | ariadne3d/nets.py:19 | python:S6985 | night/AaKNuDvJgDY9FuzkhcuX | 00a7099 | Setting weights\_only=True makes torch.load use the restricted unpickler, which resolves S6985 at its cause rat …  plain counters, all of which that mode supports, so loading and resuming should behave the same; the external pretrained ARiADNE checkpoint is not in the workspace and could not be checked. |
| AaKNuDvTgDY9Fuzkhcuh | go2\_lab/exploration/dense\_planner.py:42 | python:S6985 | night/AaKNuDvTgDY9Fuzkhcuh | 196ef73 | Setting weights\_only=True is the safe loading mode python:S6985 asks for, so the issue is fixed rather than su … ts, and ariadne\_planner.py already loads the RA-L 2024 checkpoint with torch.load's default, which is weights\_only=True on the documented torch 2.11, so loading behavior should be unchanged. |
| AaKNuDvKgDY9FuzkhcuY | ariadne3d/eval3d.py:73 | pythonsecurity:S8707 | night/AaKNuDvKgDY9FuzkhcuY | 8f01cd8 | The flagged os.makedirs sink and the later open() now use a realpath-resolved --out that must sit inside the w …  validation rather than suppression. The default "eval" and documented usages behave as before; only --out paths resolving outside those roots are now rejected, which is inherent to the fix. |
| AaKNuDvKgDY9FuzkhcuZ | ariadne3d/eval3d.py:88 | pythonsecurity:S8707 | night/AaKNuDvKgDY9FuzkhcuZ | 51971cc | The output path is now resolved with realpath and checked against the working and temp directory roots (with a … e, JSON contents, default output location and documented usages are unchanged; the only difference is that --out locations outside those roots are now rejected, which is inherent to the fix. |
| AaKNuDvcgDY9Fuzkhcus | tools/compose\_video.py:35 | pythonsecurity:S8707 | night/AaKNuDvcgDY9Fuzkhcus | 8c9132a | The glob at the flagged line now uses a realpath-resolved pattern that must sit under the working directory or … umented uses (\`logs/exploration/\<run\>\` and \`…/tiles\`) still work with the same matching and sorting; only panel directories outside those roots are now refused, which is inherent to the fix. |
| AaKNuDvegDY9Fuzkhcu1 | tools/eval\_exploration.py:79 | pythonsecurity:S8707 | night/AaKNuDvegDY9Fuzkhcu1 | 54ec955 | efficiency() now resolves the log path with realpath and checks it against separator-terminated logs/ and temp … , where the simulator writes its logs) and the parsing and output are unchanged; only run folders outside logs/ and the system temp folder are now refused, which is the intended restriction. |
| AaKNuDvbgDY9Fuzkhcur | tools/make\_figures.py:296 | pythonsecurity:S8707 | night/AaKNuDvbgDY9Fuzkhcur | bcc5372 | The path opened at the flagged line is now resolved with realpath and checked against a fixed, separator-termi … ly --map3d paths outside the repo's parent folder are newly refused, which is inherent to the fix; the base is somewhat broad, and the separate --exploration and --mount reads are unchanged. |
| AaKNuDvbgDY9Fuzkhcup | tools/make\_figures.py:298 | pythonsecurity:S8707 | night/AaKNuDvbgDY9Fuzkhcup | 5ff18d9 | The flagged open() at original line 298 and the other --exploration uses (fig2, fig4) now take a realpath-reso …  escapes are rejected without any suppression. The default and documented in-repo runs behave as before; only --exploration paths outside those roots are now refused, which the fix requires. |
| AaKNuDvbgDY9Fuzkhcuo | tools/make\_figures.py:305 | pythonsecurity:S8707 | night/AaKNuDvbgDY9Fuzkhcuo | 13d03de | The --mount path is now canonicalized with realpath and must sit inside the repository or the current director … sing the issue. The default path, in-tree paths and the skip when the file is missing still work as before; only existing files outside those roots are newly refused, which the fix requires. |
| AaKNuDvWgDY9Fuzkhcuk | tools/map3d\_viewer.py:40 | pythonsecurity:S8707 | night/AaKNuDvWgDY9Fuzkhcuk | 9f3f50e | Both CLI-supplied directories are now resolved with realpath and checked against separator-terminated project  … on. Documented usage (logs/... inside the project) produces the same page; the only differences are the intended rejection of outside paths and an absolute path in the final 'wrote' message. |
| AaKNuDvWgDY9Fuzkhcui | tools/map3d\_viewer.py:53 | pythonsecurity:S8707 | night/AaKNuDvWgDY9Fuzkhcui | 9c1a1e5 | The flagged open() of exploration\_log.csv now uses a realpath-resolved path checked against the repository and … ed usage under logs/exploration, the missing-log case and the coverage parsing behave as before; only paths outside those roots are now rejected, which is the restriction the rule calls for. |
| AaKNuDvWgDY9Fuzkhcuj | tools/map3d\_viewer.py:68 | pythonsecurity:S8707 | night/AaKNuDvWgDY9Fuzkhcuj | 487565a | The output path flagged at the write is now resolved with realpath and checked against separator-terminated al … The documented \`logs/...\` usage, the generated page and the printed messages are unchanged; only directories outside those roots are now refused, which is the restriction the rule calls for. |
| AaKNuDvZgDY9Fuzkhcun | tools/snapshots\_to\_gif.py:21 | pythonsecurity:S8707 | night/AaKNuDvZgDY9Fuzkhcun | 259f63e | run\_dir is canonicalized with realpath and checked against separator-terminated allowed roots (the repository  … sed. The documented logs/exploration/\<run\> usage, the GIF output and the printed message are unchanged; only directories outside those roots are now refused, which is the purpose of the fix. |

Together in the local branch `night/combined`, tests passing: 15 fixes.

## Not fixed

| Issue | File | Rule | Why |
|---|---|---|---|
| AaKNuDvbgDY9Fuzkhcuq | tools/make\_figures.py:172 | pythonsecurity:S8707 | The fix only removes the duplicate open() in fig4(); main() still opens the same exploration\_log.csv from the  … argument and passes its rows to fig4(). Behavior is unchanged, but no path validation or containment was added, so the path traversal remains at the sink in main() instead of being resolved. |

Out of scope, never attempted (19):

- 1 × results/map3d\_viewer\_tilt0.html is not a Python source file
- 2 × run.sh is not a Python source file
- 8 × tools/lidar\_mount\_study.py imports warp, which needs the simulator
- 2 × tools/map3d\_viewer\_template.html is not a Python source file
- 1 × go2\_lab/exploration/ariadne\_planner.py cannot be tested: it needs third\_party/ARiADNE-ROS-Planner, which is not in the repository
- 3 × ariadne3d/driver3d.py cannot be tested: its training loop runs only on a CUDA GPU
- 2 × tools/map3d.py imports pxr, which needs the simulator

## Your decisions

1. Review `night/combined`, then push it yourself. Night Shift never pushes.
2. `night/AaKNuDtvgDY9FuzkhcuV` is fine alone but not in `night/combined`: It conflicts with a fix that is already in night/combined
3. `night/AaKNuDvKgDY9FuzkhcuZ` is fine alone but not in `night/combined`: It conflicts with a fix that is already in night/combined
4. `night/AaKNuDvbgDY9Fuzkhcuo` is fine alone but not in `night/combined`: It conflicts with a fix that is already in night/combined
5. `night/AaKNuDvWgDY9Fuzkhcui` is fine alone but not in `night/combined`: It conflicts with a fix that is already in night/combined
6. `night/AaKNuDvWgDY9Fuzkhcuj` is fine alone but not in `night/combined`: It conflicts with a fix that is already in night/combined
7. Fix by hand, or accept in SonarQube: `AaKNuDvbgDY9Fuzkhcuq`.

## Interruptions and waiting

- No interruptions.
- Waited 6 h 39 min in 14 stretches: nothing to do, watching SonarQube for new issues.
- SonarQube checks: 14, of which 0 failed. 0 issues queued.

## Cost

At least $7.44 for 48 agent runs, by Tirion's estimate. On a subscription this is usage, not a bill.

The total is incomplete: 6 runs had calls without a price or was cut off. Each counted $0.50 extra towards the limit.

Counted towards the limit: $10.44 of $20.00.

Run 9f6ae0be-7087-4165-abd9-273bec49af8f. Built from the log and the saved state, without a model. Rebuild it with `npm run report`.
