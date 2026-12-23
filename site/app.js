import { costOf, RATES, scoreRound } from './score.js'
import { earlyNote, homeNote, planTools } from './early.js'

const $ = (id) => document.getElementById(id)
const el = (tag, props = {}, ...kids) => {
  const node = Object.assign(document.createElement(tag), props)
  node.append(...kids)
  return node
}
const load = async (path) => {
  const res = await fetch(path)
  if (!res.ok) throw new Error(`${path}: ${res.status}`)
  return res.json()
}
const percent = (n) => `${Math.round(n)}%`
const usd = (n) => `$${n.toFixed(2)}`
const time = (m) => (m < 60 ? `${Math.round(m)} min` : `${Math.floor(Math.round(m) / 60)} h ${Math.round(m) % 60} min`)
const outcome = (r) => (r.finished ? 'Finished' : `Not finished: ${r.why}`)

const tip = $('tip')
function tipped(node, words) {
  const show = () => {
    tip.textContent = words
    tip.hidden = false
    const at = node.getBoundingClientRect()
    tip.style.left = `${Math.max(8, Math.min(innerWidth - tip.offsetWidth - 8, at.left + at.width / 2 - tip.offsetWidth / 2))}px`
    tip.style.top = `${at.top > tip.offsetHeight + 12 ? at.top - tip.offsetHeight - 8 : at.bottom + 8}px`
  }
  const hide = () => (tip.hidden = true)
  node.addEventListener('pointerenter', show)
  node.addEventListener('focus', show)
  node.addEventListener('pointerleave', hide)
  node.addEventListener('blur', hide)
  return node
}
addEventListener('scroll', () => (tip.hidden = true), { passive: true })

let picked = null
let redraw = () => {}
const who = (tool) => {
  const name = el('button', { type: 'button', className: 'who' }, tool)
  name.setAttribute('aria-pressed', String(picked === tool))
  name.addEventListener('click', () => {
    const place = name.closest('[id]').id
    picked = picked === tool ? null : tool
    redraw()
    ;[...document.querySelectorAll(`#${place} .who`)].find((n) => n.textContent === tool)?.focus()
  })
  return name
}
const rowOf = (tool, ...kids) => el('div', { className: tool === picked ? 'row picked' : 'row' }, who(tool), ...kids)

function axis(max, step, name) {
  const line = el('div', { className: 'axis' })
  for (let v = 0, n = 0; v <= max; v += step, n++) {
    const tick = el('i', { className: n % 2 ? 'odd' : '' }, name(v))
    tick.style.left = `${(100 * v) / max}%`
    line.append(tick)
  }
  return el('div', { className: 'row' }, el('span'), line, el('span'))
}

function drawShift(round, rows) {
  const step = 240
  const max = Math.ceil(Math.max(...rows.map((r) => r.minutes)) / step) * step
  const lines = rows.map((row) => {
    const bar = el('div', { className: 'blocks' })
    for (const run of round.runs.filter((r) => r.tool === row.tool)) {
      const block = el('button', { type: 'button', className: run.finished ? 'done' : 'miss' })
      block.style.width = `${(100 * run.minutes) / max}%`
      const words = `${run.kind}, size ${run.size}, run ${run.n}\n${outcome(run)}\n${time(run.minutes)}, ${usd(run.modelUsd)} of model money`
      block.setAttribute('aria-label', `${row.tool}: ${words.replaceAll('\n', '. ')}`)
      bar.append(tipped(block, words))
    }
    return rowOf(row.tool, bar, el('span', {}, `${row.finished}/${row.runs}`))
  })
  $('shift').classList.toggle('picking', picked !== null)
  $('shift').replaceChildren(...lines, axis(max, step, (v) => (v ? `${v / 60} h` : '0')))
}

function drawScore(round, rows) {
  const at = (v) => `${v}%`
  const base = rows.find((r) => r.tool === round.baseline)
  const lines = rows.map((row) => {
    const line = el('div', { className: 'base' })
    line.style.left = at(base.score)
    const range = el('div', { className: 'range' })
    range.style.left = at(row.interval[0])
    range.style.width = at(row.interval[1] - row.interval[0])
    const dot = el('div', { className: 'dot' })
    dot.style.left = at(row.score)
    const track = el('div', { className: 'track', tabIndex: 0 }, line, range, dot)
    const words = `${percent(row.score)} of the work finished\nRange ${row.interval.map(percent).join(' to ')}\n${round.baseline}: ${percent(base.score)}`
    track.setAttribute('role', 'img')
    track.setAttribute('aria-label', `${row.tool}: ${words.replaceAll('\n', '. ')}`)
    return rowOf(row.tool, tipped(track, words), el('span', {}, percent(row.score)))
  })
  $('score').replaceChildren(...lines, axis(100, 25, percent), el('p', { className: 'under' }, `Dashed line: ${round.baseline}, ${percent(base.score)}`))
}

const headRow = (names, left) => el('thead', {}, el('tr', {}, ...names.map((n, i) => el('th', { scope: 'col', className: left.includes(i) ? 'l' : '' }, n))))

function drawTable(round, rows) {
  const kinds = [...new Set(round.runs.map((r) => r.kind))]
  const shared = (row) => rows.filter((r) => r.place === row.place).length > 1
  const sizes = Object.entries({ S: 'Small', M: 'Medium', L: 'Large' }).filter(([s]) => round.runs.some((r) => r.size === s))
  const body = rows.map((row) => {
    const count = (is) => {
      const own = round.runs.filter((r) => r.tool === row.tool && is(r))
      const done = own.filter((r) => r.finished).length
      return el('td', { className: done === own.length ? 'main' : '' }, String(done), el('span', { className: 'low' }, ` of ${own.length}`))
    }
    return el('tr', { className: row.tool === picked ? 'picked' : '' },
      el('td', { title: shared(row) ? 'Shared place' : '' }, `${shared(row) ? '=' : ''}${row.place}`),
      el('td', { className: 'l' }, row.tool, ...(planTools(round).has(row.tool) ? [el('span', { className: 'low' }, ' plan')] : [])),
      el('td', { className: 'main' }, percent(row.score)),
      el('td', { className: 'main' }, row.costPerPoint === null ? 'none' : usd(row.costPerPoint)),
      el('td', { className: 'main' }, String(row.handSteps)),
      ...sizes.map(([s]) => count((r) => r.size === s)),
      el('td', {}, row.medianMinutes === null ? 'none' : time(row.medianMinutes)),
      ...kinds.map((kind) => count((r) => r.kind === kind)))
  })
  $('table').replaceChildren(headRow(['Place', 'Tool', 'Work finished', 'Cost of a point', 'Hand steps', ...sizes.map(([, name]) => name), 'Usual time', ...kinds], [1]), el('tbody', {}, ...body))
}

function drawPair(round, rates) {
  const pair = [$('a').value, $('b').value]
  const jobs = [...new Map(round.runs.map((r) => [r.job, r])).values()]
  const sum = [0, 0]
  const body = jobs.map((job) => {
    const cells = pair.flatMap((tool, i) => {
      const own = round.runs.filter((r) => r.tool === tool && r.job === job.job)
      const cost = own.reduce((n, r) => n + costOf(r, rates), 0)
      sum[i] += cost
      const done = own.filter((r) => r.finished).length
      const marks = own.map((r) => el('span', { className: r.finished ? 'ok' : 'no', title: outcome(r) }, r.finished ? '✓' : '■'))
      return [el('td', {}, el('span', { className: 'marks' }, ...marks), `${done} of ${own.length}`), el('td', {}, usd(cost))]
    })
    return el('tr', {}, el('td', { className: 'l' }, job.kind, ' ', el('small', {}, `size ${job.size}`)), ...cells)
  })
  body.push(el('tr', { className: 'sum' }, el('td', { className: 'l' }, 'Whole shift'), ...pair.flatMap((tool, i) => {
    const own = round.runs.filter((r) => r.tool === tool)
    return [el('td', {}, `${own.filter((r) => r.finished).length} of ${own.length}`), el('td', {}, usd(sum[i]))]
  })))
  $('pair').replaceChildren(headRow(['Job', `${pair[0]} finished`, `${pair[0]} cost`, `${pair[1]} finished`, `${pair[1]} cost`], [0]), el('tbody', {}, ...body))
}

const MARKS = { building: '◐', planned: '○' }
function drawRoadmap(steps) {
  $('road').replaceChildren(...[...new Set(steps.map((s) => s.when))].map((when) => el('div', {}, el('h3', {}, when),
    ...steps.filter((s) => s.when === when).map((s) => el('div', { className: 'item' }, el('span', { title: s.state }, MARKS[s.state] ?? '✓'),
      el('div', {}, el('b', {}, s.title), el('ul', {}, ...s.items.map((i) => el('li', {}, i)))))))))
}


load('data/roadmap.json').then(drawRoadmap, () => ($('road').textContent = 'The roadmap did not load. Reload the page.'))
load('data/round.json').then((round) => {
  for (const node of document.querySelectorAll('[data-example]')) node.hidden = !round.example
  $('round-name').textContent = round.name.toLowerCase()
  const note = earlyNote(round)
  $('early').hidden = note === null
  $('early').textContent = note ?? ''
  const home = homeNote(round)
  $('home').hidden = home === null
  $('home').textContent = home ?? ''
  const tools = [...new Set(round.runs.map((r) => r.tool))]
  const pairs = tools.length > 1
  $('compare').hidden = !pairs
  for (const id of ['a', 'b']) $(id).append(...tools.map((t) => el('option', {}, t)))
  if (pairs) $('b').value = tools[1]
  const form = $('rates')
  const rates = () => Object.fromEntries(Object.entries(RATES).map(([k, usual]) => {
    const v = form.elements[k].valueAsNumber
    return [k, v >= 0 ? v : usual]
  }))
  const usual = scoreRound(round.runs)
  const draw = () => {
    const now = rates()
    const rows = scoreRound(round.runs, { rates: now })
    drawShift(round, usual)
    drawScore(round, rows)
    drawTable(round, rows)
    if (pairs) drawPair(round, now)
  }
  redraw = draw
  draw()
  form.addEventListener('input', draw)
  form.addEventListener('reset', () => setTimeout(draw))
  form.addEventListener('submit', (e) => e.preventDefault())
  if (pairs) for (const id of ['a', 'b']) $(id).addEventListener('change', () => drawPair(round, rates()))
}).catch(() => ($('shift').textContent = 'The results did not load. Reload the page.'))
