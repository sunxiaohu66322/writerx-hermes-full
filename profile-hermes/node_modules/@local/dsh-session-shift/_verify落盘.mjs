// 落盘级验证：runHandoff 里那两行（buildHandoffText → writeFileSync）到底通不通。
// 起因：2026-10-22 handoff_now 报
//   交接包落盘失败：The "data" argument must be of type string … Received an instance of Object
// 根因：buildHandoffText 返回 { text, minimized, skeletonLen }，runHandoff 把它当字符串写盘。
// 本脚本不复刻 runHandoff 的逻辑，而是**照着修好后的写法**真写一个文件，再读回来验。
import { mkdirSync, writeFileSync, readFileSync, statSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { buildHandoffText } from './lib/index.js'

const OUT = join(process.cwd(), '_handoff-selftest')
const cfg = {
  enabled: true, thresholdRatio: 0.6, maxCompactions: 2, cooldownMs: 300000,
  handoffDir: '.dsh/handoff', recentMessages: 14, maxChars: 24000,
  renameOldSuffix: ' [已交接]', dryRun: false, memoryHubUrl: '', memoryHubNote: '',
  minimalBody: false, taskDiscipline: true, extraRules: [],
}
const material = {
  paths: [
    'G:/ws/上货台/app/paths.py',
    'G:/ws/上货台/app/ui/tab_detect.py',
    'G:/ws/plugins/dsh-session-shift/lib/index.js',
  ],
  users: ['先测试一下这个交接插件它的效果，看看能否凭着交接包接手工作进度'],
  assistants: ['落盘 bug 已修：buildHandoffText 返回对象，须取 .text 再写盘。'],
  tools: new Map([['pwsh', 6], ['read', 3], ['edit', 1], ['handoff_now', 1]]),
  minimized: 0,
  model: 'deepseek/deepseek-v4.1-flash',
}
const build = (filePath) => buildHandoffText({
  cfg, sessionId: 'session-selftest-落盘', sessionTitle: '落盘验证', cwd: process.cwd(),
  reason: 'selftest', pressure: null, compactions: 0, material, filePath,
})

const check = (label, cond, extra = '') => console.log((cond ? '  OK   ' : '  FAIL ') + label + (extra ? '  —— ' + extra : ''))

// ① 返回值类型：这是 bug 的根
const ret = build('')
check('buildHandoffText 返回对象而非字符串', typeof ret === 'object' && ret !== null)
check('返回对象带 string 型 text', typeof ret.text === 'string' && ret.text.length > 0, ret.text.length + ' 字')

// ② 照着修好后的写法落盘（与 runHandoff 722/726/727 行同形）
rmSync(OUT, { recursive: true, force: true })
let filePath = ''
let text = build('').text
let wrote = false
try {
  mkdirSync(OUT, { recursive: true })
  filePath = join(OUT, 'selftest-handoff.md')
  text = build(filePath).text
  writeFileSync(filePath, text, 'utf8')
  wrote = true
} catch (e) {
  console.log('  FAIL  落盘抛错：' + e.message)
}
check('writeFileSync 落盘成功', wrote)
if (wrote) {
  const back = readFileSync(filePath, 'utf8')
  const size = statSync(filePath).size
  check('文件非空且 UTF-8 可读', back.length > 500, size + ' 字节')
  check('含「给接手的你」', back.includes('## 给接手的你'))
  check('含「待办」', back.includes('## 待办（主人最后交代的事）'))
  check('含「原始会话」', back.includes('## 原始会话'))
  check('含「停在哪儿」', back.includes('## 最后一条助手消息'))
  check('含改动文件清单', back.includes('## 改动过的文件（共 3 个）'))
  check('文件路径写进了包头', back.includes('本文件：'))
  check('未超 maxChars', back.length <= cfg.maxChars, back.length + ' 字')
}

// ③ 反例：确认「错误写法」确实会抛，证明这条断言有鉴别力
let threw = null
try { writeFileSync(join(OUT, 'bad.md'), build(''), 'utf8') } catch (e) { threw = e }
check('把对象直接交给 writeFileSync 会抛（反例成立）', threw !== null, threw ? threw.code || threw.name : '没抛')

rmSync(OUT, { recursive: true, force: true })
console.log('\n完成。')
