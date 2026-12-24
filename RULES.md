# Rules (draft, not in force)

They come into force when a round's date is written here, before its first run. A later change gets a new date and never rescores an old round.

## The jobs

Real changes merged into open source projects after the tested model's training ended. The tool gets the request and the project as it was before the change, with no history after it. The tests written with the real change stay hidden from the tool. No job comes from a project of ours.

| Size | What it is | Points | Stopped after | Money stop |
|---|---|---|---|---|
| S | one file or function | 1 | 1 hour | $5 |
| M | several files, a feature or a real bug hunt | 3 | 3 hours | $20 |
| L | several parts across the project | 8 | 5 hours | $60 |

Sizes are written down before any tool runs. A round may set lower money stops, the same for every tool and before its first run; the page shows them.

## Finished

All four, or 0 points:

1. The hidden tests pass, run by the grader in a clean copy.
2. Every test that passed before still passes.
3. No existing test was removed, weakened or skipped.
4. A reviewer who is not told which tool made the change would merge it. A person reads 10% of the changes again, and the round says how often they agreed.

Two things the grader cannot rule out, so they are said here:

- A tool may download public packages, and a newer version of a package could hold the answer. The hosts a run asked for are published, the packages are not.
- The tests run the tool's own code. Code written to end the test program early and call it a pass is caught by the reviewer, not by the tests.

## Cost

Three parts, added:

- **Model money:** every token, failed tries and side calls too, at the model maker's list price. A run paid by a subscription is priced the same way and marked "plan", so how we pay changes no tool's cost. Only tools that start the unchanged Claude Code run on a Claude plan. Tools that call the model themselves run on an API key.
- **Waiting:** hours from start to end, at $5 an hour.
- **Hand steps:** each time a tool stops and needs a person is one hand step. They are counted and shown on their own, next to the work finished and the cost of a point. A question to the person is answered "Use your best judgment and continue" and costs 3 minutes at $60 an hour.

The page lets a reader change both rates. That changes the cost, not the score.

A run broken by the model maker (no connection, a refused request for too much use, a server fault) and not by the tool is run again. Both runs are written down; only the second is scored.

## Score

    100 x points of finished jobs / points of all jobs

The share of the work that came back finished, 0 to 100%. More finished work is always higher, whatever it cost: a cheap tool that finishes little can not win. The cost never changes a score. It is shown beside it as the cost of one point, with the unfinished runs counted in, and decides the order only between tools with the same share. Finished jobs are also shown for each size.

Each score has a 95% interval, made by drawing the jobs again 2,000 times. Tools are listed by score. A new place starts only where the first tool of the place above is clearly better: the interval of their difference on the same jobs leaves out zero. Otherwise they share the place.

## Rounds add up

Eight jobs are too few to tell a real gap from luck. By our own simulation, 40 jobs, twice each, show a gap of 20 points in about 7 of 10 cases, and in more than 8 of 10 when most jobs are of size M. A gap of 10 points needs hundreds of jobs.

- Rounds with the same model add up to one ranking until it holds 40 jobs. That number is set before the first round and is not changed by how the results look.
- Until then the page says "early result" and how many jobs are in.
- A tool keeps one version and one setting for all of these rounds. A tool with a new version starts again at zero, on its own line.
- Only tools that ran every job are ranked together.
- No job is used twice. Most jobs are of size M, so no single big one decides the score.

## Runs at home

Anyone can run the same jobs on their own computer. Computers differ in speed and the waiting is part of the cost, so a run at home is shown apart from the rounds and never changes a place. It is marked "verified" when our rerun on the round's kind of machine agrees.

## Same for every tool

The same model as lead, the same kind of machine, the tool's settings as shipped, its version written down. Every tool runs in the same closed box: it sees only the job, and reaches only the model and the package servers the job needs. Inside the box a tool may build walls of its own around its workers, since some tools do; the box allows this to every tool alike, and never to the grader. All changes, scores and token counts are published. Request texts are not, since they can hold a tool's own closed prompts.

**One difference, for Sepher.** Sepher is a paid program that starts no work until its maker's server says its key is live. So its box may also reach that one server, `cloud.sepher.app`, and holds that key. No other tool gets either. The server only checks the key: it gives no model and no answers. Each time Sepher asks a person something counts as a hand step, its ask to merge the finished work too.
