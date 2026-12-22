# The goals for Sepher, in order

Each is given to Sepher as written. After each one its time, cost, questions and failures go in `LOG.md`, the failed ones too.

1. **Connector and first tool.** A connector starts one tool on a folder with a request, answers questions with "Use your best judgment and continue", stops at the time limit and hands back the changed folder. The first is plain Claude Code. Done when: a stand-in tool finishes, asks, hangs and crashes in tests, and each gives the right record.
2. **Cost meter.** A small local server between the tool and the model maker. It holds the real key so the tool never sees it, counts tokens by kind for every request, and refuses requests past the run's money stop. Done when: tests against a stand-in server show the count, the stop, and no key in any log or file.
3. **Grader.** Runs the hidden tests and the old tests in a clean copy, refuses a change that weakens a test, and asks a reviewer who is not told the tool. Done when: planted changes that cheat, break an old test, or only look right are each refused with the reason.
4. **Job collector.** Turns a merged open source change into a job: request, start folder with no later history, hidden tests, size. Done when: a job from a local sample project fails its hidden tests at the start and passes them with the real change.
5. **Round runner.** A GitHub Actions workflow, started by hand only, on GitHub's own machines only, never on a pull request from a stranger. One machine a run; it writes `site/data/round.json` in the shape the page reads. Done when: a round of stand-in tools fills the page.
6. **The other six connectors.** Sepher, T3 Code, Agent Orchestrator, OpenCode, Pi, Cline, one goal each. Done when: each finishes one small job on a GitHub machine.
7. **Page goes live.** Every push to main publishes `site/` with GitHub Pages. Done when: the address answers with the pushed page.
8. **Run it yourself.** A fork with its own key can run one tool and see its page; a sent result is checked for shape and marked "not verified" until a rerun agrees. Done when: a fork by a second account does it from the written steps alone.
