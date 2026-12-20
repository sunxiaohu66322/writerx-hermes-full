/**
 * WriterX Hermes 系统自检（只读 + 少量写本地报告）
 * 用法: node syscheck.mjs [--json]
 */
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const DSH_HOME = 'F:\\Users\\Administrator\\AppData\\Roaming\\WriterX Hermes\\dsh-home'
const APP = 'F:\\Users\\Administrator\\AppData\\Roaming\\WriterX Hermes'
const PROFILE = path.join(DSH_HOME, 'profiles', 'hermes')
const PATCH = path.join(PROFILE, 'cordis.patch.yml')
const SAMPLER_JSON = path.join(PROFILE, 'sampler.json')
const SAMPLER_LOG = path.join(PROFILE, 'sampler.log')
const SERVER_LOG = path.join(APP, 'server.log')
const REPORT_DIR = path.join(PROFILE, '.hermes', 'system-debug')
const NODE = 'H:\\WriterXHermes\\app\\1007\\node\\node.exe'

const results = { at: new Date().toISOString(), checks: [] }
function check(name, ok, detail) {
  results.checks.push({ name, ok: !!ok, detail })
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' — ' + String(detail).slice(0, 200) : ''))
}

// 1. 路径
check('存在 DSH_HOME', existsSync(DSH_HOME), DSH_HOME)
check('存在 profile cordis.patch.yml', existsSync(PATCH), PATCH)
check('存在 sampler.json', existsSync(SAMPLER_JSON), SAMPLER_JSON)
check('存在 sampler 插件', existsSync(path.join(PROFILE, 'plugins', 'sampler', 'lib', 'index.js')))

// 2. 读 sampler.json 参数
let sampler = null
try { sampler = JSON.parse(readFileSync(SAMPLER_JSON, 'utf8')); check('sampler.json 可解析', true) } catch (e) { check('sampler.json 可解析', false, e.message) }
if (sampler) {
  check('temperature 已设', typeof sampler.temperature === 'number', sampler.temperature)
  check('topP 已设（但不一定生效）', typeof sampler.topP === 'number', sampler.topP)
}

// 3. cordis.patch.yml 里 mcp-codegraph 段（简单文本扫描，避免依赖 YAML 库）
let patchText = ''
try { patchText = readFileSync(PATCH, 'utf8') } catch {}
check('mcp-codegraph 配置存在', patchText.includes('mcp-codegraph'))
check('serverName 是 codegraph', patchText.includes('serverName: codegraph'))
check('agent-default-model provider openscale', patchText.includes('provider: openscale'))

// 4. sampler.log 最近是否有 llm/stream 记录
try {
  const lines = readFileSync(SAMPLER_LOG, 'utf8').trim().split(/\r?\n/)
  const last = lines[lines.length - 1]
  check('sampler.log 有记录', lines.length > 0, last && last.slice(0, 160))
  check('sampler.log 有 llm/stream 行', lines.some(l => l.includes('llm/stream')))
  check('sampler.log 有 apply 行', lines.some(l => l.includes('"hook":"apply"')))
} catch (e) { check('sampler.log 可读', false, e.message) }

// 5. server.log 最近一行 boot + 最近的 mcp 相关
try {
  const lines = readFileSync(SERVER_LOG, 'utf8').trim().split(/\r?\n/)
  const boots = lines.filter(l => l.includes('boot build='))
  check('server.log 有 boot 行', boots.length > 0, boots[boots.length - 1].slice(0, 120))
  const mcp = lines.filter(l => /CodeGraph MCP/i.test(l))
  check('server.log 有 CodeGraph MCP 行（提示而非报错）', mcp.length > 0, mcp[mcp.length - 1] && mcp[mcp.length - 1].slice(0, 140))
} catch (e) { check('server.log 可读', false, e.message) }

// 6. 服务端口（不强制）
try {
  const r = execFileSync(NODE, ['-e', "require('net').connect(3876,'127.0.0.1',()=>process.exit(0)).on('error',()=>process.exit(2))"], { timeout: 6000 })
  check('3876 端口可连接', true)
} catch (e) { check('3876 端口可连接', false, 'exit ' + e.status) }

// 7. 写报告
const okCount = results.checks.filter(c => c.ok).length
results.summary = { total: results.checks.length, ok: okCount, fail: results.checks.length - okCount }
try {
  mkdirSync(REPORT_DIR, { recursive: true })
  writeFileSync(path.join(REPORT_DIR, 'last-check.json'), JSON.stringify(results, null, 2), 'utf8')
  console.log(`\n${okCount}/${results.checks.length} 通过；报告：${path.join(REPORT_DIR, 'last-check.json')}`)
} catch (e) { console.log('报告写失败：' + e.message) }
process.exit(results.summary.fail === 0 ? 0 : 1)
