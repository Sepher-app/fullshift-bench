// Reads the model maker's token counts out of one response and prices them.
import { readFileSync } from 'node:fs'

export const KINDS = ['input', 'output', 'cacheRead', 'cacheWrite5m', 'cacheWrite1h']

const isNum = (v) => typeof v === 'number' && Number.isFinite(v)
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

function emptyUsage() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, webSearch: 0, model: null }
}

// Latest value seen wins for each kind the usage object names.
function take(into, usage) {
  if (!isObj(usage)) return
  if (isNum(usage.input_tokens)) into.input = usage.input_tokens
  if (isNum(usage.output_tokens)) into.output = usage.output_tokens
  if (isNum(usage.cache_read_input_tokens)) into.cacheRead = usage.cache_read_input_tokens
  if (isObj(usage.server_tool_use) && isNum(usage.server_tool_use.web_search_requests)) into.webSearch = usage.server_tool_use.web_search_requests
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
  sum.webSearch = (a?.webSearch ?? 0) + (b?.webSearch ?? 0)
  return sum
}

const INPUT_KINDS = ['input', 'cacheRead', 'cacheWrite5m', 'cacheWrite1h']

// A price can carry `above: { tokens, ...kinds }`: when all input tokens together,
// cache included, pass `tokens`, those kinds are priced at the higher rates.
function rateFor(usage, price) {
  const above = price?.above
  if (!isObj(above) || !isNum(above.tokens)) return price
  const inputTokens = INPUT_KINDS.reduce((n, k) => n + (usage?.[k] ?? 0), 0)
  return inputTokens > above.tokens ? { ...price, ...above } : price
}

// A web search is $0.01 unless the price says otherwise; a price that names it and gives no number is a gap.
export const WEB_SEARCH_USD = 0.01
const withSearch = (price) => (isObj(price) ? { webSearch: WEB_SEARCH_USD, ...price } : price)

// True when every kind and web searches have a price, in the base rates and in the higher ones.
export function priceComplete(price) {
  const full = (p) => isObj(p) && [...KINDS, 'webSearch'].every((k) => isNum(p[k]))
  const base = withSearch(price)
  return full(base) && (base.above === undefined || full({ ...base, ...base.above }))
}

export function usdOf(usage, price) {
  const rate = rateFor(usage, withSearch(price))
  let usd = 0
  for (const k of [...KINDS, 'webSearch']) {
    const n = usage?.[k] ?? 0
    if (!n) continue
    const p = rate?.[k]
    if (!isNum(p)) throw new Error(`no price for ${k}`)
    usd += k === 'webSearch' ? n * p : (n * p) / 1_000_000
  }
  return usd
}

// Reads runner/prices.json: model name -> price per kind (dollars per million tokens), web searches in dollars each.
export function loadPrices(file = new URL('./prices.json', import.meta.url)) {
  const data = JSON.parse(readFileSync(file, 'utf8'))
  return Object.fromEntries(Object.entries(data.models).map(([m, p]) => [m, { ...p, webSearch: data.webSearchUsd }]))
}
