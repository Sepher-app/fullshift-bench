# What Sepher did

Cost is an estimate: tokens at list price, paid by a Claude plan. A failed try is a check of Sepher's that went red. A hand step is anything a person or another assistant had to do between the start and the landing.

| Goal | Date | Sepher | Time | Cost | Hand steps | Failed tries | Commit |
|---|---|---|---|---|---|---|---|
| 1. Connector and first tool | 22 Dec 2026 | 0.5.3 | 30 to 47 min, the start was not written down | $1.97 | 1 | 3 | 5516c17 |

## Notes

**Goal 1.** Sepher stopped once, by its own fault: it took the missing `run-tool.mjs`, which was not built yet, for the test's helper `tool.mjs`, and refused correct tests. The hand step was to tell it so and have the helpers renamed. The goal's text was written by hand with Claude Code, and the finished code was read and its 25 tests run again on Windows after it landed. It has not been run on macOS or Linux yet.
