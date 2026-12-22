import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const helper = fileURLToPath(new URL('./helpers/key-leak-run.mjs', import.meta.url))

function filesUnder(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name)
    if (statSync(p).isDirectory()) out.push(...filesUnder(p))
    else out.push(p)
  }
  return out
}

function run() {
  const key = 'madeup-key-' + randomBytes(12).toString('hex')
  const dir = mkdtempSync(path.join(tmpdir(), 'meter-key-'))
  const child = spawnSync(process.execPath, [helper], {
    env: { ...process.env, LEAK_TEST_KEY: key, LEAK_TEST_DIR: dir },
    encoding: 'utf8',
    timeout: 60000,
  })
  return { key, dir, child }
}

test('the key is in no output, answer, request record or file, and the log has one counted line per request', () => {
  const { key, dir, child } = run()
  try {
    assert.equal(child.status, 0, child.stderr)
    assert.ok(!child.stdout.includes(key), 'key in the printed answers')
    assert.ok(!child.stderr.includes(key), 'key in stderr')
    const result = JSON.parse(child.stdout)
    assert.deepEqual(
      result.answers.map((a) => [a.label, a.status]),
      [['json', 200], ['maker 401', 401], ['stream', 200], ['no token', 401], ['past stop', 402], ['maker down', 502]],
    )
    assert.ok(!JSON.stringify(result.requests).includes(key), 'key in requests()')

    const files = filesUnder(dir)
    assert.ok(files.length >= 1, 'no log file written')
    for (const f of files) assert.ok(!readFileSync(f).toString('latin1').includes(key), `key in ${f}`)

    const lines = readFileSync(path.join(dir, 'meter.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.equal(lines.length, 6)
    for (const l of lines) {
      assert.deepEqual(Object.keys(l).sort(), ['at', 'model', 'path', 'refused', 'spentUsd', 'status', 'usage', 'usd'])
      assert.ok(!Number.isNaN(Date.parse(l.at)))
    }
    const byStatus = (s) => lines.filter((l) => l.status === s)
    const json = lines.find((l) => l.usage && l.usage.input === 1000)
    assert.equal(json.usage.output, 200)
    assert.ok(Math.abs(json.usd - 0.006) < 1e-9)
    const stream = lines.find((l) => l.usage && l.usage.input === 2000)
    assert.equal(stream.usage.output, 600)
    assert.deepEqual(byStatus(402).map((l) => l.refused), ['money stop'])
    assert.deepEqual(byStatus(502).map((l) => l.refused), [null])
    assert.equal(byStatus(401).filter((l) => l.refused === 'no token').length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the meter prints nothing to stdout or stderr apart from the helper’s own answers', () => {
  const { dir, child } = run()
  try {
    assert.equal(child.status, 0, child.stderr)
    assert.equal(child.stderr, '')
    assert.doesNotThrow(() => JSON.parse(child.stdout))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
