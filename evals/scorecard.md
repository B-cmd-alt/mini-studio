# Scorecard

One row per eval run, newest last. `checks` are pass/fail facts read from the plan, the database and the trace. `judge` is the mean rubric score from 0 to 1 (see `rubric.ts`). Details of each run are in `results/`.

Commit ids in the rows up to 2026-12-08 are from this project's earlier history and do not resolve in this repository.

| when (UTC) | commit | level | model | checks | judge | cost | failing |
|---|---|---|---|---|---|---|---|
| 2026-12-03 17:50 | 2d20cbe | plan | anthropic/claude-haiku-5.5 | 23/23 | 0.651 | $0.09 | - |
| 2026-12-03 17:51 | 2d20cbe | agent | anthropic/claude-haiku-5.5 | 41/43 | - | $0.05 | repair-once/finishes_the_turn, repair-once/says_shot_2_is_still_wrong |
| 2026-12-03 17:54 | 4700fbd | plan | anthropic/claude-haiku-5.5 | 23/23 | 0.657 | $0.09 | - |
| 2026-12-03 17:54 | 4700fbd | agent | anthropic/claude-haiku-5.5 | 43/43 | - | $0.05 | - |
| 2026-12-03 18:14 | 4071949 | film | anthropic/claude-haiku-5.5 | 11/11 | 0.771 | $0.80 | - |
| 2026-12-03 18:16 | 4071949+ | plan | anthropic/claude-haiku-5.5 | 23/23 | 0.625 | $0.09 | - |
| 2026-12-03 18:18 | 4071949+ | plan | anthropic/claude-haiku-5.5 | 23/23 | 0.724 | $0.08 | - |
| 2026-12-03 18:20 | 87e32cf | agent | anthropic/claude-haiku-5.5 | 43/43 | - | $0.05 | - |
| 2026-12-05 17:28 | 7e06dcf+ | agent | anthropic/claude-haiku-5.5 | 5/5 | - | $0.00 | - |
| 2026-12-05 17:28 | 7e06dcf+ | agent | anthropic/claude-haiku-5.5 | 3/4 | - | $0.01 | preference-changes/the_old_one_is_gone |
| 2026-12-05 17:29 | 7e06dcf+ | agent | anthropic/claude-haiku-5.5 | 6/6 | - | $0.00 | - |
| 2026-12-05 17:30 | 7e06dcf+ | agent | anthropic/claude-haiku-5.5 | 48/49 | - | $0.06 | decline/asks_before_spending |
| 2026-12-05 17:41 | 7e06dcf+ | agent | anthropic/claude-haiku-5.5 | 52/52 | - | $0.07 | - |
