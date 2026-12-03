// 生成一份**真会话**的交接包样张，供人工审阅（不落 .dsh/handoff、不建会话、不改标题）。
// 用法：node _demo交接包.mjs [会话缓存文件名] [输出文件]
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildHandoffText, resolveConfig } from './lib/index.js'

const DIR = 'I:\\DSHHome\\storages\\session_projcache\\sessions'
const want = process.argv[2] || ''
const out = process.argv[3] || join(process.cwd(), '_demo-交接包.md')

function turnsOf(file) {
  const j = JSON.parse(readFileSync(file, 'utf8'))
  const rows = (j && j.record && j.record.rows) || {}
  const turns = (rows.turnOutline && rows.turnOutline.val && rows.turnOutline.val.turns) || []
  const title = (rows.title && rows.title.val) || '（无标题）'
  return { turns, title }
}

let file = want ? join(DIR, want) : ''
if (!file) {
  let bestN = 0
  for (const name of readdirSync(DIR)) {
    if (!name.endsWith('.json')) continue
    const full = join(DIR, name)
    let n = 0
    try { n = turnsOf(full).turns.filter((t) => String(t.prompt || '').trim() !== '').length } catch { continue }
    if (n > bestN) { bestN = n; file = full }
  }
}

const { turns, title } = turnsOf(file)
const prompts = turns.map((t) => String(t.prompt || '').trim()).filter((s) => s !== '')
const responses = turns.map((t) => String(t.response || '').trim()).filter((s) => s !== '')
const cfg = resolveConfig({ enabled: true, outline: true, outlineMax: 24, outlineChars: 90 })

const built = buildHandoffText({
  cfg,
  sessionId: file.split('\\').pop().replace(/^session-/, '').replace(/\.json$/, ''),
  sessionTitle: title,
  cwd: 'G:/Users/Administrator/Documents/deepseek-harness/default-workspace',
  reason: 'demo（人工审阅样张，未落盘、未建会话）',
  pressure: null,
  compactions: 0,
  material: {
    paths: ['G:/ws/上货台/app/paths.py', 'G:/ws/plugins/dsh-session-shift/lib/index.js'],
    users: prompts,
    assistants: responses.slice(-8),
    tools: new Map([['pwsh', 42], ['read', 31], ['edit', 12]]),
    minimized: 0,
    model: 'deepseek/deepseek-v4.1-flash',
  },
  filePath: '',
})

writeFileSync(out, built.text, 'utf8')
console.log('会话：' + title + '（用户发言 ' + prompts.length + ' 条）')
console.log('样张：' + out)
console.log('字符：' + built.text.length)
