# What Sepher did

Cost is an estimate: tokens at list price, paid by a Claude plan. A failed try is a check of Sepher's that went red. A hand step is anything a person or another assistant had to do between the start and the landing.

| Goal | Date | Sepher | Time | Cost | Hand steps | Failed tries | Commit |
|---|---|---|---|---|---|---|---|
| 1. Connector and first tool | 22 Dec 2026 | 0.5.3 | 30 to 47 min, the start was not written down | $1.97 | 1 | 3 | 5516c17 |
| 2. Cost meter | 22 Dec 2026 | 0.5.3 | 31 min | $2.49 | 1 | 0 | 2fed7d5 |

## Notes

**Goal 1.** Sepher stopped once, by its own fault: it took the missing `run-tool.mjs`, which was not built yet, for the test's helper `tool.mjs`, and refused correct tests. The hand step was to tell it so and have the helpers renamed. The goal's text was written by hand with Claude Code, and the finished code was read and its 25 tests run again on Windows after it landed. It has not been run on macOS or Linux yet.

**Goal 2.** The first version passed every check of Sepher's and was still wrong: an answer that came compressed or was cut off halfway was counted as $0. Reading the code by hand found it before it landed. The hand step was to send Sepher the missing requirements as one more task, which it built in 8 minutes. Part of the cause was ours: the longer text of goal 2 was not on GitHub yet when the goal started, and Sepher builds from there. The check Sepher gave the extra task proved only that main was merged in, so the three cases were tried again by hand after the landing: all are counted right.
