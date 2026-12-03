/**
 * Hook smoke test — runs the real plugin code against a fake cordis context.
 *
 * Proves, without booting WriterX:
 *   1. apply() registers exactly one `llm/fetch` listener;
 *   2. that listener rewrites `init.body` so a `{role:'system'}` message carrying
 *      the armour (and the marker) sits at index 0;
 *   3. the rewrite is idempotent — re-entering with the already-injected body
 *      does not insert a second copy;
 *   4. a non-JSON / stream body is left untouched.
 *
 * Run: node test/hook-smoke.mjs
 */

import assert from 'node:assert/strict'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply, name, inject } from '../lib/index.js'
import { MARKER } from '../lib/armor-core.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ARMOR = resolve(HERE, '../armor.md')

const listeners = []
const logs = []
const ctx = {
  logger: {
    info: (line) => logs.push(`INFO ${line}`),
    warn: (line) => logs.push(`WARN ${line}`),
    debug: (line) => logs.push(`DEBUG ${line}`),
  },
  on(event, handler) {
    listeners.push({ event, handler })
    return () => {}
  },
  effect() { return () => {} },
}

assert.equal(name, 'armor-llm')
assert.deepEqual(inject, ['llm'])
apply(ctx, { file: ARMOR })

assert.equal(listeners.length, 1, 'exactly one listener registered')
assert.equal(listeners[0].event, 'llm/fetch', 'listener is on llm/fetch')

const hook = listeners[0].handler

/** Run the hook once and return the body the "provider" would have received. */
async function runHook(body, options = { provider: 'simon-inkos', model: 'deepseek-v4.1-flash' }) {
  const init = { method: 'POST', headers: { 'content-type': 'application/json' }, body }
  let dispatched = 0
  await hook(options, 'https://example.invalid/v1/chat/completions', init, async () => {
    dispatched += 1
    return new Response('{}', { status: 200 })
  })
  assert.equal(dispatched, 1, 'next() must be dispatched exactly once')
  return init.body
}

// --- 1. OpenAI chat shape ---------------------------------------------------
const original = JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: '开始写第一章' }], stream: true })
const first = await runHook(original)
const parsedFirst = JSON.parse(first)
assert.equal(parsedFirst.messages.length, 2)
assert.equal(parsedFirst.messages[0].role, 'system')
assert.ok(parsedFirst.messages[0].content.includes(MARKER), 'marker present')
assert.ok(parsedFirst.messages[0].content.length > 1000, 'armour text is substantial')
assert.equal(parsedFirst.messages[1].content, '开始写第一章', 'user message untouched')
assert.equal(parsedFirst.stream, true, 'other fields preserved')

// --- 2. Idempotency ---------------------------------------------------------
const second = await runHook(first)
assert.equal(JSON.parse(second).messages.length, 2, 'no duplicate insertion')

// --- 3. Anthropic / responses shapes ---------------------------------------
const anthropic = await runHook(JSON.stringify({ model: 'claude', system: 'base', messages: [{ role: 'user', content: 'hi' }] }))
assert.ok(JSON.parse(anthropic).system.startsWith(MARKER), 'anthropic system string prefixed')

const responses = await runHook(JSON.stringify({ model: 'gpt', instructions: 'base', input: [] }))
assert.ok(JSON.parse(responses).instructions.startsWith(MARKER), 'responses instructions prefixed')

// --- 4. Untouched transports ------------------------------------------------
const raw = '{not json'
assert.equal(await runHook(raw), raw, 'non-JSON body forwarded verbatim')

const streamBody = new ReadableStream({ start(c) { c.close() } })
const streamInit = { body: streamBody }
await hook({ provider: 'p', model: 'm' }, 'https://example.invalid', streamInit, async () => new Response('{}'))
assert.equal(streamInit.body, streamBody, 'stream body not replaced')

// --- 5. Uint8Array body ----------------------------------------------------
const bytes = new TextEncoder().encode(JSON.stringify({ messages: [{ role: 'user', content: 'x' }] }))
const converted = await runHook(bytes)
assert.ok(converted instanceof Uint8Array, 'Uint8Array preserved as bytes')
assert.ok(new TextDecoder().decode(converted).includes(MARKER))

// --- 6. allowlist -----------------------------------------------------------
apply(ctx, { file: ARMOR, providers: ['only-this'] })
const hook2 = listeners[listeners.length - 1].handler
const init2 = { body: JSON.stringify({ messages: [{ role: 'user', content: 'k' }] }) }
await hook2({ provider: 'not-listed', model: 'm' }, 'https://example.invalid', init2, async () => new Response('{}'))
assert.ok(!init2.body.includes(MARKER), 'provider allowlist respected')

const init3 = { body: JSON.stringify({ messages: [{ role: 'user', content: 'k' }] }) }
await hook2({ provider: 'only-this', model: 'm' }, 'https://example.invalid', init3, async () => new Response('{}'))
assert.ok(init3.body.includes(MARKER), 'allowed provider still injected')

console.log('PASS hook-smoke')
console.log(`armour chars: ${parsedFirst.messages[0].content.length}`)
console.log(`injected head: ${parsedFirst.messages[0].content.slice(0, 120).replace(/\n/g, ' / ')}`)
console.log(`logs: ${logs.slice(0, 2).join(' | ').slice(0, 400)}`)
