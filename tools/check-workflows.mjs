// Guards for the workflow files, reading the YAML by lines (no dependency).
// checkWorkflow: every workflow. checkRoundWorkflow: .github/workflows/round.yml only.

const GITHUB_LABEL = /^(ubuntu|windows|macos)-[A-Za-z0-9._-]+$/;

const lines = (text) => text.replace(/\r\n?/g, '\n').split('\n');
const indentOf = (line) => line.match(/^ */)[0].length;
const isBlank = (line) => /^\s*(#.*)?$/.test(line);
const stripComment = (line) => line.replace(/(^|\s)#.*$/, '');

// The lines under a top-level key (such as `on:` or `jobs:`), without the key line.
function section(all, key) {
  const start = all.findIndex((l) => new RegExp(`^["']?${key}["']?\\s*:`).test(l));
  if (start < 0) return null;
  const out = { head: all[start], body: [] };
  for (let i = start + 1; i < all.length; i++) {
    if (!isBlank(all[i]) && indentOf(all[i]) === 0) break;
    out.body.push(all[i]);
  }
  return out;
}

// The keys directly under a section body (the lines at its smallest indent).
function childKeys(body) {
  const real = body.filter((l) => !isBlank(l));
  if (!real.length) return [];
  const min = Math.min(...real.map(indentOf));
  const keys = [];
  body.forEach((l, i) => {
    if (isBlank(l) || indentOf(l) !== min) return;
    const m = l.trim().match(/^["']?([\w.-]+)["']?\s*:\s*(.*)$/);
    if (m) keys.push({ name: m[1], rest: stripComment(m[2]).trim(), index: i });
  });
  return keys;
}

function eventNames(all) {
  const on = section(all, 'on');
  if (!on) return null;
  const inline = stripComment(on.head.replace(/^["']?on["']?\s*:/, '')).trim();
  if (inline) return inline.replace(/[[\]]/g, '').split(',').map((s) => s.trim()).filter(Boolean);
  return childKeys(on.body).map((k) => k.name);
}

function jobsOf(all) {
  const jobs = section(all, 'jobs');
  if (!jobs) return [];
  const keys = childKeys(jobs.body);
  return keys.map((k, n) => {
    const end = n + 1 < keys.length ? keys[n + 1].index : jobs.body.length;
    return { name: k.name, lines: jobs.body.slice(k.index + 1, end) };
  });
}

function matrixValues(all, name) {
  const out = [];
  for (let i = 0; i < all.length; i++) {
    const m = stripComment(all[i]).trim().match(new RegExp(`^${name}\\s*:\\s*(.*)$`));
    if (!m) continue;
    if (m[1].startsWith('[')) {
      out.push(...m[1].replace(/[[\]]/g, '').split(',').map((s) => s.trim().replace(/^["']|["']$/g, '')));
    } else if (!m[1]) {
      for (let j = i + 1; j < all.length; j++) {
        const item = all[j].match(/^\s*-\s*(.+)$/);
        if (!item) break;
        out.push(stripComment(item[1]).trim().replace(/^["']|["']$/g, ''));
      }
    }
  }
  return out;
}

function runsOnProblems(all, where) {
  const problems = [];
  all.forEach((raw) => {
    const m = stripComment(raw).match(/^\s*(?:-\s+)?runs-on\s*:\s*(.*)$/);
    if (!m) return;
    const value = m[1].trim().replace(/^["']|["']$/g, '');
    const matrix = value.match(/^\$\{\{\s*matrix\.([\w-]+)\s*\}\}$/);
    if (matrix) {
      const values = matrixValues(all, matrix[1]);
      if (!values.length) problems.push(`${where}: runs-on uses matrix.${matrix[1]}, but its values are not listed in the file.`);
      for (const v of values) {
        if (!GITHUB_LABEL.test(v)) problems.push(`${where}: runs-on matrix value "${v}" is not one of GitHub's own machines.`);
      }
    } else if (!GITHUB_LABEL.test(value)) {
      problems.push(`${where}: runs-on "${value}" is not one of GitHub's own machines (ubuntu-*, windows-*, macos-*).`);
    }
  });
  return problems;
}

export function checkWorkflow(text, fileName = 'workflow') {
  const all = lines(text);
  const problems = runsOnProblems(all, fileName);
  const events = eventNames(all) ?? [];
  if (events.includes('pull_request_target')) problems.push(`${fileName}: pull_request_target is not allowed.`);
  if (events.includes('pull_request')) {
    all.forEach((raw, i) => {
      for (const m of stripComment(raw).matchAll(/secrets\.([A-Za-z_][\w]*)/g)) {
        if (m[1] !== 'GITHUB_TOKEN') problems.push(`${fileName}: line ${i + 1} gives the secret ${m[1]} to a workflow a pull request can start.`);
      }
    });
  }
  return problems;
}

// Text of every `run:` script in a job's lines, with its first line number.
function runScripts(jobLines) {
  const scripts = [];
  for (let i = 0; i < jobLines.length; i++) {
    const m = jobLines[i].match(/^(\s*)(?:-\s+)?run\s*:\s*(.*)$/);
    if (!m) continue;
    const keyIndent = jobLines[i].indexOf('run');
    const value = m[2];
    if (/^[|>][+-]?\d*\s*(#.*)?$/.test(value)) {
      const block = [];
      let j = i + 1;
      while (j < jobLines.length && (isBlank(jobLines[j]) || indentOf(jobLines[j]) > keyIndent)) block.push(jobLines[j++]);
      scripts.push(block.join('\n'));
      i = j - 1;
    } else {
      const block = [value];
      let j = i + 1;
      while (j < jobLines.length && !isBlank(jobLines[j]) && indentOf(jobLines[j]) > keyIndent && !/^\s*-\s|^\s*[\w-]+\s*:/.test(jobLines[j])) block.push(jobLines[j++]);
      scripts.push(block.join('\n'));
    }
  }
  return scripts;
}

export function checkRoundWorkflow(text) {
  const all = lines(text);
  const problems = [];
  const f = 'round.yml';

  const on = section(all, 'on');
  const events = eventNames(all);
  if (!on || !events) problems.push(`${f}: it has no "on" section.`);
  else {
    if (events.length !== 1 || events[0] !== 'workflow_dispatch') {
      problems.push(`${f}: a round may start only by hand (workflow_dispatch), but "on" has: ${events.join(', ') || 'nothing'}.`);
    }
    const dispatch = childKeys(on.body).find((k) => k.name === 'workflow_dispatch');
    if (dispatch) {
      const rest = on.body.slice(dispatch.index + 1);
      const inputsAt = childKeys(rest).find((k) => k.name === 'inputs');
      const names = inputsAt ? childKeys(rest.slice(inputsAt.index + 1)).map((k) => k.name) : [];
      // round and really are needed; slots and before are optional, for running missing slots again
      for (const want of ['round', 'really']) {
        if (!names.includes(want)) problems.push(`${f}: workflow_dispatch has no input "${want}".`);
      }
      for (const n of names) if (!['round', 'really', 'slots', 'before'].includes(n)) problems.push(`${f}: workflow_dispatch has an unexpected input "${n}".`);
    }
  }

  const jobs = jobsOf(all);
  if (!jobs.length) problems.push(`${f}: it has no jobs.`);
  for (const job of jobs) {
    const body = job.lines.filter((l) => !isBlank(l));
    const top = body.length ? Math.min(...body.map(indentOf)) : 0;
    const direct = (key) => {
      for (const l of body) {
        if (indentOf(l) !== top) continue;
        const m = stripComment(l).trim().match(new RegExp(`^${key}\\s*:\\s*(.*)$`));
        if (m) return m[1].trim().replace(/^["']|["']$/g, '');
      }
      return null;
    };
    // main only; the collect job may add that it still runs when a machine failed
    const ifValue = direct('if')?.replace(/['"]/g, '') ?? '';
    const mainOnly = ifValue === 'github.ref == refs/heads/main' ||
      (job.name === 'collect' && ifValue.startsWith('github.ref == refs/heads/main && '));
    if (!mainOnly) problems.push(`${f}: job "${job.name}" must have if: github.ref == 'refs/heads/main'.`);
    if (direct('runs-on') !== 'ubuntu-latest') problems.push(`${f}: job "${job.name}" must run on ubuntu-latest.`);
    if (['run', 'collect'].includes(job.name) && direct('environment') !== 'round') problems.push(`${f}: job "${job.name}" must use environment: round.`);
    if (job.name === 'run') {
      const text = job.lines.join('\n');
      if (direct('timeout-minutes') !== '360') problems.push(`${f}: job "run" must have timeout-minutes: 360, the most GitHub gives.`);
      const parallel = text.match(/^\s*max-parallel\s*:\s*(\d+)/m);
      if (!parallel || Number(parallel[1]) > 6) problems.push(`${f}: job "run" must have max-parallel of at most 6.`);
    }
    // the key and the plan token: a value only in the run job, gated by really; the plan job may only test them
    for (const secret of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN']) {
      const gated = new RegExp(`^\\s*${secret}\\s*:\\s*\\$\\{\\{\\s*inputs\\.really\\s*==\\s*'run'\\s*&&\\s*secrets\\.${secret}\\s*\\|\\|\\s*''\\s*\\}\\}\\s*$`);
      const tested = new RegExp(`^\\s*[A-Z_]+\\s*:\\s*\\$\\{\\{\\s*secrets\\.${secret}\\s*!=\\s*''\\s*&&\\s*'yes'\\s*\\|\\|\\s*'no'\\s*\\}\\}\\s*$`);
      for (const raw of job.lines) {
        const line = stripComment(raw);
        if (!line.includes(`secrets.${secret}`)) continue;
        const ok = (job.name === 'run' && gated.test(line)) || (job.name === 'plan' && tested.test(line));
        if (!ok) problems.push(`${f}: job "${job.name}" uses the secret ${secret} in a way that is not allowed (only the run job, as an env value gated by inputs.really being run; the plan job may only test it for yes or no).`);
      }
    }
    for (const script of runScripts(job.lines)) {
      if (script.includes('${{')) problems.push(`${f}: job "${job.name}" puts a \${{ }} value into a shell line; pass it through env: instead.`);
    }
  }
  if (!jobs.some((j) => j.name === 'run')) problems.push(`${f}: it has no job named "run".`);
  return problems;
}

// Run by hand: node tools/check-workflows.mjs
if (import.meta.url === new URL(process.argv[1] ?? '', 'file:///').href) {
  const { readdirSync, readFileSync } = await import('node:fs');
  const dir = '.github/workflows';
  let bad = 0;
  for (const f of readdirSync(dir).filter((n) => /\.ya?ml$/.test(n))) {
    const t = readFileSync(`${dir}/${f}`, 'utf8');
    const p = [...checkWorkflow(t, f), ...(f === 'round.yml' ? checkRoundWorkflow(t) : [])];
    for (const x of p) console.log(x);
    bad += p.length;
  }
  process.exit(bad ? 1 : 0);
}
