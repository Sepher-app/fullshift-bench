# FullShift Bench

A whole shift of real coding work, done by coding tools with nobody at the desk. It measures how much of the work comes back finished, and what that cost.

**State: being built. No tool has been run and there are no results yet.** The page in `site/` shows example numbers under made-up tool names.

**Who makes it.** The makers of Sepher, which is one of the tools tested. So the rules are published before a round, plain Claude Code is the baseline in every table, our losses are shown like everyone else's, and anyone can run it again.

- `RULES.md`: what is a finished job, what is a cost, how the score is made. A draft until the first round's date is written on it.
- `site/data/roadmap.json`: the roadmap, the only copy. The page draws it.
- `goals/GOALS.md`: the work left, in order.
- `site/score.js`: the scoring. The page and the runner use the same file.

    npm test          all the tests
    npm run site      the page at http://localhost:4178

## Run it at home

You can run one job yourself. **The command is not published yet**, so for now you run it from a copy of this repository with `node bin/fullshift.mjs`.

- You need Node 22 or newer, and Docker 28 or newer, with Docker running.
- Start `fullshift` with no arguments. It checks your computer, then asks its questions: which tool, which job, what pays, which model and the most it may spend. Each question shows its default in brackets.
- The tool sees only the job, never your files.
- Your key or plan token is kept in memory only. It is never written to a file.
- The result is your own run, not verified, one job only.
- To try it, pick the example job `jobs/example-twice`.
- **The tool's box is a little more open than Docker's own.** Some tools build walls of their own around their workers with bubblewrap, so the tool's container gets Docker's own seccomp profile with seven system calls added (`docker/tool-seccomp.json`, explained in `docker/tool-seccomp.md`). AppArmor is switched off for it, and so is the hiding of the kernel's files under `/proc` and `/sys`. The box allows this to every tool alike. Nothing else is loosened: the tool still runs as the user `fullshift`, never as root, with no new powers gained, the inner network only, and only the job's folder. The grader and the gate keep Docker's defaults.

**How it is built.** The start (the rules, the scoring, the page) was made by hand with Claude Code. The goals in `goals/GOALS.md` are given to Sepher; each one's time, cost and failures are written in `goals/LOG.md`.

Code: MIT. The typeface in `site/fonts` is under the SIL Open Font License. The paintings are public domain, from Wikimedia Commons. The Sepher name and logo are not covered by the MIT license.
