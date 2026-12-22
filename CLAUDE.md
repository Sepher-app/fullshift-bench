# FullShift Bench

Gives the same real coding jobs to several tools and counts what comes back finished and what it cost. `RULES.md` is what is measured, `goals/GOALS.md` the work in order.

- Plain JavaScript modules, Node 22 or newer. No dependency and no build step; ask before adding one.
- `npm test` runs everything in `test/`. A test never calls a model, the network or an installed coding tool: a small stand-in program plays the tool.
- It must work on Windows, macOS and Linux: no shell strings, paths through `node:path`, a program and all its children ended on every system.
- `site/score.js` is the only scoring and `site/data/roadmap.json` the only roadmap. `site/data/round.json` holds example numbers until a real round.
- The project is public. No key, token, personal name, email address or path of one computer in any file, test, log or commit message.
- No tool gets special treatment, Sepher included: what one connector may do, all may do.
- Plain words in anything a person reads.
