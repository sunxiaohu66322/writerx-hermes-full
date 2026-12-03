// 验证：新交接包是否带「长任务纪律」与「待办」，以及体积是否仍受 maxChars 约束。
// 直接 import 插件真实模块，不复制代码 —— 测的就是即将上线的这一份。
import { buildHandoffText as buildHandoffTextForTest } from './lib/index.js'

const users = [], assistants = []
for (let k = 1; k <= 120; k++) {
  users.push('第' + k + '轮：' + '用户提问内容'.repeat(30))
  assistants.push('第' + k + '轮回复：' + '助手回答内容'.repeat(60))
}
const material = {
  paths: Array.from({ length: 200 }, (_, i) => 'G:/ws/file' + i + '.py'),
  users, assistants,
  tools: new Map([['read', 120], ['edit', 80], ['pwsh', 60]]),
  minimized: 0,
  model: 'deepseek/deepseek-v4.1-flash',
}
const base = {
  sessionId: 'session-abcdef12-3456', sessionTitle: '测试会话', cwd: 'G:/ws',
  reason: 'manual', pressure: { surfaceTokens: 180000, contextWindow: 200000, ratio: 0.9 },
  compactions: 1, filePath: 'G:/ws/.dsh/handoff/x.md', material,
}
const DEF = {
  enabled: true, thresholdRatio: 0.6, maxCompactions: 2, cooldownMs: 300000,
  handoffDir: '.dsh/handoff', recentMessages: 14, maxChars: 24000,
  renameOldSuffix: ' [已交接]', dryRun: false, memoryHubUrl: '', memoryHubNote: '',
  minimalBody: false, taskDiscipline: true, extraRules: [],
}

const on = buildHandoffTextForTest({ ...base, cfg: DEF })
const off = buildHandoffTextForTest({ ...base, cfg: { ...DEF, taskDiscipline: false } })
const withRules = buildHandoffTextForTest({ ...base, cfg: { ...DEF, extraRules: ['本机路径一律用反斜杠', '改完必须重启 DSH'] } })

const check = (label, cond) => console.log((cond ? '  OK   ' : '  FAIL ') + label)

console.log('常态字数:', on.text.length, '（上限 24000）')
console.log('关掉纪律块:', off.text.length)
check('字数在 maxChars 之内', on.text.length <= 24000)
check('超上限时尾部（原始会话）仍在', on.text.includes('## 原始会话'))
check('超上限时待办仍在', on.text.includes('## 待办'))
check('含「长任务纪律」标题', on.text.includes('## 长任务纪律'))
check('含 500 字写入纪律', on.text.includes('内容不超过 500 字'))
check('含重试 1 次规则', on.text.includes('只重试 1 次'))
check('含禁止贴日志规则', on.text.includes('禁止把日志、代码、文件原文贴进对话'))
check('含「待办」章节', on.text.includes('## 待办（主人最后交代的事）'))
check('待办取的是最后一条用户消息', on.text.includes('第120轮'))
check('关掉时确实不含纪律块', !off.text.includes('## 长任务纪律'))
check('extraRules 被写入', withRules.text.includes('本机路径一律用反斜杠') && withRules.text.includes('改完必须重启 DSH'))
check('纪律块在「给接手的你」之后', on.text.indexOf('## 给接手的你') < on.text.indexOf('## 长任务纪律'))
check('纪律块在「改动过的文件」之前', on.text.indexOf('## 长任务纪律') < on.text.indexOf('## 改动过的文件'))
check('待办在「停在哪儿」之后', on.text.indexOf('## 最后一条助手消息') < on.text.indexOf('## 待办'))

console.log('\n--- 新段落节选 ---')
const a = on.text.indexOf('## 长任务纪律')
console.log(on.text.slice(a, a + 700))
