# FullShift Bench

A whole shift of real coding work, done by coding tools with nobody at the desk. It measures how much of the work comes back finished, and what that cost.

**State: being built. No tool has been run and there are no results yet.** The page in `site/` shows example numbers under made-up tool names.

**Who makes it.** The makers of Sepher, which is one of the tools tested. So the rules are published before a round, plain Claude Code is the baseline in every table, our losses are shown like everyone else's, and anyone can run it again.

- `RULES.md`: what is a finished job, what is a cost, how the score is made. A draft until the first round's date is written on it.
- `site/data/roadmap.json`: the roadmap, the only copy. The page draws it.
- `goals/GOALS.md`: the work left, in order.
- `site/score.js`: the scoring. The page and the runner use the same file.

    npm test          the scoring's tests
    npm run site      the page at http://localhost:4178

**How it is built.** The start (the rules, the scoring, the page) was made by hand with Claude Code. The goals in `goals/GOALS.md` are given to Sepher; each one's time, cost and failures are written in `goals/LOG.md`.

Code: MIT. The typeface in `site/fonts` is under the SIL Open Font License. The paintings are public domain, from Wikimedia Commons. The Sepher name and logo are not covered by the MIT license.
