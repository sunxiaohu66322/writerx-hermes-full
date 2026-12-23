import { writeFileSync, mkdirSync } from 'node:fs'
import { apply, DEFAULTS } from './lib/index.js'

const TMP = 'D:\\DSH_Cache\\cache\\tmp\\ctxmode-test'
mkdirSync(TMP, { recursive: true })
const big = Array.from({ length: 400 }, (_, i) => `writer line ${i + 1} ` + 'z'.repeat(30)).join('\n')
writeFileSync(TMP + '\\writer-big.txt', big, 'utf8')

const listeners = {}
const ctx = {
  logger: { info: (...a) => console.log('INFO', ...a), warn: (...a) => console.log('WARN', ...a) },
  on(name, fn, options) { listeners[name] = { fn, options } },
  get() { return undefined },
}
apply(ctx, { ...DEFAULTS })
let pass = 0
let fail = 0
const check = (name, ok, detail = '') => { if (ok) pass++; else fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`) }

check('post listener registered', Boolean(listeners['tools/post-execute']))
check('no pre-execute read deny', !listeners['tools/pre-execute'])
check('post listener prepended', listeners['tools/post-execute']?.options?.prepend === true)

let readNext = false
const readResult = await listeners['tools/post-execute'].fn(
  { name: 'read', arguments: { file_path: 'x' }, agent: { session: { header: { id: 'w' } } } },
  { isError: false, content: [{ type: 'text', text: big }] },
  async () => { readNext = true; return { kind: 'accept', content: [{ type: 'text', text: big }] } },
)
check('read untouched', readNext && readResult?.content?.[0]?.text === big, `len=${readResult?.content?.[0]?.text?.length}`)

const shell = await listeners['tools/post-execute'].fn(
  { name: 'pwsh', arguments: { command: 'writer big list' }, agent: { session: { header: { id: 'w' } } } },
  { isError: false, content: [{ type: 'text', text: big }] },
  async () => ({ kind: 'accept', content: [{ type: 'text', text: big }] }),
)
const ptr = shell?.content?.[0]?.text ?? ''
check('large non-read output replaced', shell?.kind === 'accept' && ptr.length > 0 && ptr.length < 2048 && ptr.length < big.length / 10, `in=${big.length} out=${ptr.length}`)
check('pointer uses DSH MCP prefix', ptr.includes('mcp__context-mode__ctx_search') && !ptr.includes('mcp__plugin_context-mode'))
check('pointer project is WriterX', ptr.includes('G:\\Users\\Administrator\\Documents\\WriterX'))

const small = 'small writer output'
const smallResult = await listeners['tools/post-execute'].fn(
  { name: 'pwsh', arguments: { command: 'echo hi' }, agent: { session: { header: { id: 'w' } } } },
  { isError: false, content: [{ type: 'text', text: small }] },
  async () => ({ kind: 'accept', content: [{ type: 'text', text: small }] }),
)
check('small output untouched', smallResult?.content?.[0]?.text === small)

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
