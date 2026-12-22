// Reads the model maker's token counts out of one response and prices them.

export const KINDS = ['input', 'output', 'cacheRead', 'cacheWrite5m', 'cacheWrite1h']

const isNum = (v) => typeof v === 'number' && Number.isFinite(v)
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

function emptyUsage() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, model: null }
}

// Latest value seen wins for each kind the usage object names.
function take(into, usage) {
  if (!isObj(usage)) return
  if (isNum(usage.input_tokens)) into.input = usage.input_tokens
  if (isNum(usage.output_tokens)) into.output = usage.output_tokens
  if (isNum(usage.cache_read_input_tokens)) into.cacheRead = usage.cache_read_input_tokens
  if (isObj(usage.cache_creation)) {
    if (isNum(usage.cache_creation.ephemeral_5m_input_tokens)) into.cacheWrite5m = usage.cache_creation.ephemeral_5m_input_tokens
    if (isNum(usage.cache_creation.ephemeral_1h_input_tokens)) into.cacheWrite1h = usage.cache_creation.ephemeral_1h_input_tokens
  } else if (isNum(usage.cache_creation_input_tokens)) {
    into.cacheWrite5m = usage.cache_creation_input_tokens
  }
}

function parse(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

export function usageOf(text, contentType) {
  const out = emptyUsage()
  try {
    const body = String(text ?? '')
    if (String(contentType ?? '').includes('text/event-stream')) {
      for (const line of body.split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue
        const e = parse(line.slice(5).trim())
        if (!isObj(e)) continue
        if (e.type === 'message_start' && isObj(e.message)) {
          if (typeof e.message.model === 'string') out.model = e.message.model
          take(out, e.message.usage)
        } else if (e.type === 'message_delta') {
          take(out, e.usage)
        }
      }
    } else {
      const b = parse(body)
      if (isObj(b)) {
        if (typeof b.model === 'string') out.model = b.model
        take(out, b.usage)
      }
    }
  } catch {
    // never throws on bad input
  }
  return out
}

export function addUsage(a, b) {
  const sum = {}
  for (const k of KINDS) sum[k] = (a?.[k] ?? 0) + (b?.[k] ?? 0)
  return sum
}

export function usdOf(usage, price) {
  let usd = 0
  for (const k of KINDS) {
    const n = usage?.[k] ?? 0
    if (!n) continue
    const p = price?.[k]
    if (!isNum(p)) throw new Error(`no price for ${k}`)
    usd += (n * p) / 1_000_000
  }
  return usd
}
