// 验证 2026-10-27 的「前期目录 + 后期详情」改造：
// 交接包必须带「## 全程梗概（目录 …）」节，且这一节跨全程均匀取样、不受 maxChars 预算裁剪。
// 用**真实会话缓存里的真实用户发言**跑，不用假数据（假数据证明不了覆盖率与预算行为）。
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { buildHandoffText, resolveConfig } from './lib/index.js'

const DIR = 'I:\\DSHHome\\storages\\session_projcache\\sessions'
const argFile = process.argv[2] || ''

let pass = 0
let fail = 0
const check = (label, cond, extra) => {
  if (cond) { pass += 1; console.log('  OK   ' + label + (extra ? '  —— ' + extra : '')) }
  else { fail += 1; console.log('  FAIL ' + label + (extra ? '  —— ' + extra : '')) }
}

function turnsOf(file) {
  const j = JSON.parse(readFileSync(file, 'utf8'))
  const rows = (j && j.record && j.record.rows) || {}
  const turns = (rows.turnOutline && rows.turnOutline.val && rows.turnOutline.val.turns) || []
  const title = (rows.title && rows.title.val) || '（无标题）'
  return { turns, title }
}

// 挑「用户发言最多」的会话，而不是「文件最大」的 —— 文件大小由工具输出撑起来，
// 和用户发言条数无关（第一次跑就栽在按大小挑，只拿到 22 条）。
function pickSession() {
  let best = ''
  let bestN = 0
  for (const name of readdirSync(DIR)) {
    if (!name.endsWith('.json')) continue
    const full = join(DIR, name)
    let n = 0
    try { n = turnsOf(full).turns.filter((t) => String(t.prompt || '').trim() !== '').length } catch { continue }
    if (n > bestN) { bestN = n; best = full }
  }
  return best
}

const file = argFile || pickSession()
if (!file) { console.log('没有可用会话缓存'); process.exit(1) }
const { turns, title } = turnsOf(file)

const prompts = turns.map((t) => String(t.prompt || '').trim()).filter((s) => s !== '')
const responses = turns.map((t) => String(t.response || '').trim()).filter((s) => s !== '')

console.log('=== 0. 取样来源 ===')
console.log('  文件：' + file)
console.log('  标题：' + title)
console.log('  轮次：' + turns.length + '，其中用户发言 ' + prompts.length + ' 条')
check('有足够的真实用户发言（>=20 条）', prompts.length >= 20, prompts.length + ' 条')

const cfg = resolveConfig({ enabled: true, outline: true, outlineMax: 24, outlineChars: 90 })
check('配置解析：outline=true / outlineMax=24', cfg.outline === true && cfg.outlineMax === 24)
check('配置解析：agentPreset 默认 redteam', cfg.agentPreset === 'redteam')

const material = {
  paths: ['G:/ws/上货台/app/paths.py', 'G:/ws/plugins/dsh-session-shift/lib/index.js', 'I:/DSHHome/profiles/desktop/cordis.patch.yml'],
  users: prompts,
  assistants: responses.slice(-8),
  tools: new Map([['pwsh', 42], ['read', 31], ['edit', 12], ['grep', 9], ['handoff_now', 1]]),
  minimized: 0,
  model: 'deepseek/deepseek-v4.1-flash',
}

const built = buildHandoffText({
  cfg,
  sessionId: 'session-verify-outline',
  sessionTitle: title,
  cwd: 'G:/Users/Administrator/Documents/deepseek-harness/default-workspace',
  reason: 'verify',
  pressure: null,
  compactions: 0,
  material,
  filePath: '',
})
const text = built.text

console.log('\n=== 1. 全程梗概节存在且格式正确 ===')
const head = '## 全程梗概（目录'
check('有「全程梗概（目录」节', text.indexOf(head) >= 0)
const wantCount = Math.min(24, prompts.length)
check('抽样条数 = ' + wantCount, text.indexOf('均匀抽 ' + wantCount + ' 条') >= 0)
const first = '- 早·1/' + prompts.length + '：'
check('覆盖第 1 条（首）', text.indexOf(first) >= 0, first)
check('覆盖第 ' + prompts.length + ' 条（尾）', text.indexOf('/' + prompts.length + '：') >= 0)
const phases = ['早·', '中·', '近·'].filter((p) => text.indexOf('- ' + p) >= 0)
check('早/中/近三段都有', phases.length === 3, phases.join(' '))

console.log('\n=== 2. 位置：目录在详情之前 ===')
const iOutline = text.indexOf(head)
const iRecent = text.indexOf('## 最近用户')
check('「最近用户」节存在', iRecent >= 0)
check('梗概在最近用户之前', iOutline >= 0 && iRecent > iOutline, iOutline + ' < ' + iRecent)
const iTodo = text.indexOf('##')
check('包体非空', text.length > 3000, text.length + ' 字符')

console.log('\n=== 3. 预算不能砍掉目录（maxChars 硬约束下仍在） ===')
const tight = buildHandoffText({
  cfg: resolveConfig({ enabled: true, outline: true, outlineMax: 24, outlineChars: 90, maxChars: 4000 }),
  sessionId: 'session-verify-outline',
  sessionTitle: title,
  cwd: 'G:/ws',
  reason: 'verify-tight',
  pressure: null,
  compactions: 0,
  material,
  filePath: '',
}).text
check('maxChars=4000 下仍保留目录', tight.indexOf(head) >= 0, tight.length + ' 字符')
check('maxChars=4000 下仍有完整抽样条数', tight.indexOf('均匀抽 ' + wantCount + ' 条') >= 0)
// 回归：骨架超预算时旧写法会把「工具表」连同目录一起删掉
check('骨架超预算时工具表仍在（splice 越界回归）', tight.indexOf('## 用过的工具') >= 0)
check('maxChars 确实是硬上限（不超）', tight.length <= 4000, tight.length + ' <= 4000')

console.log('\n=== 4. 关掉开关后不出现这一节（可回退） ===')
const off = buildHandoffText({
  cfg: resolveConfig({ enabled: true, outline: false }),
  sessionId: 'session-verify-outline',
  sessionTitle: title,
  cwd: 'G:/ws',
  reason: 'verify-off',
  pressure: null,
  compactions: 0,
  material,
  filePath: '',
}).text
check('outline=false 时无目录节', off.indexOf(head) < 0)

console.log('\n=== 5. 目录全文（可见证据，只印前 8 行 + 后 3 行） ===')
const block = text.slice(iOutline, text.indexOf('## 最近用户', iOutline))
const lines = block.split('\n').filter((l) => l.trim() !== '')
for (const l of lines.slice(0, 12)) console.log('    ' + l)
if (lines.length > 15) console.log('    … 共 ' + lines.length + ' 行 …')
for (const l of lines.slice(-3)) console.log('    ' + l)

console.log('\n=== 结果 ===')
console.log('  通过 ' + pass + ' / 失败 ' + fail)
process.exit(fail === 0 ? 0 : 1)
