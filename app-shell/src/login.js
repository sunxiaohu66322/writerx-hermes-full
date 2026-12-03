// WriterX Hermes 登录页：WriterX 账号的入口，三态完整流转（登录 / 注册 /
// 找回密码），照 WriterX 桌面版的登录弹层。所有请求经 preload 桥 → 主进程 →
// WriterX Hub，渲染进程不直连 Hub。登录成功后主进程自己把窗口切到应用。
'use strict'

const $ = (id) => document.getElementById(id)

/** Send-code cooldown, like WriterX (seconds). */
const COOLDOWN_S = 60
/** Password floor for new passwords (WriterX's rule; login accepts anything the Hub does). */
const PASSWORD_MIN = 8

const state = {
  mode: 'login', // login | register | reset
  cooldown: 0,
  timer: null,
}

// 功能会员按产品分开计费（WriterX / Hermes 各自开通），只有积分包两端通用；注册不送试用。
const COPY = {
  login: { title: '登录 WriterX', sub: '用 WriterX 账号登录 Hermes · 积分包双端通用', submit: '登录', password: '密码' },
  register: { title: '注册 WriterX', sub: '注册即得每日免费次数 · 积分包双端通用', submit: '注册并登录', password: `设置密码（至少 ${PASSWORD_MIN} 位）` },
  reset: { title: '找回密码', sub: '通过注册邮箱验证码设置新密码', submit: '重置密码', password: `新密码（至少 ${PASSWORD_MIN} 位）` },
}

function setStatus(text, kind = '') {
  const el = $('status')
  el.textContent = text
  el.className = kind === '' ? 'status' : `status ${kind}`
}

function setBusy(busy) {
  $('submit').disabled = busy
  $('submit').textContent = busy ? '请稍候…' : COPY[state.mode].submit
}

function show(id, visible) {
  $(id).classList.toggle('hidden', !visible)
}

function switchMode(mode) {
  state.mode = mode
  const copy = COPY[mode]
  $('title').textContent = copy.title
  document.title = copy.title
  $('sub').textContent = copy.sub
  $('submit').textContent = copy.submit
  $('password').placeholder = copy.password
  $('password').autocomplete = mode === 'login' ? 'current-password' : 'new-password'
  $('password').value = ''
  $('code').value = ''
  show('code-row', mode !== 'login')
  show('nickname', mode === 'register')
  show('to-register', mode === 'login')
  show('to-reset', mode === 'login')
  show('to-login', mode === 'register')
  show('back-login', mode === 'reset')
  setStatus('')
  ;(mode === 'login' && $('email').value !== '' ? $('password') : $('email')).focus()
}

function validEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
}

function startCooldown() {
  state.cooldown = COOLDOWN_S
  const tick = () => {
    const button = $('send-code')
    if (state.cooldown <= 0) {
      button.disabled = false
      button.textContent = '发送验证码'
      state.timer = null
      return
    }
    button.disabled = true
    button.textContent = `${state.cooldown}s`
    state.cooldown -= 1
    state.timer = setTimeout(tick, 1000)
  }
  if (state.timer !== null) clearTimeout(state.timer)
  tick()
}

async function onSendCode() {
  const email = $('email').value.trim()
  if (!validEmail(email)) {
    setStatus('先填写有效的邮箱', 'error')
    $('email').focus()
    return
  }
  setStatus('正在发送验证码…')
  $('send-code').disabled = true
  try {
    const result = await window.writerX.sendCode(email, state.mode === 'reset' ? 'reset' : 'register')
    if (result.ok === false) throw new HubFailure(result.code, result.message)
    setStatus('验证码已发送，请查收邮箱（10 分钟内有效）', 'ok')
    startCooldown()
  } catch (error) {
    setStatus(`发送失败：${describe(error)}`, 'error')
    $('send-code').disabled = false
  }
}

async function onSubmit(event) {
  event.preventDefault()
  const email = $('email').value.trim()
  const password = $('password').value
  const code = $('code').value.trim()
  if (!validEmail(email)) return setStatus('请输入有效的邮箱地址', 'error')
  if (state.mode !== 'login' && code === '') return setStatus('请填写邮箱验证码', 'error')
  if (state.mode === 'login' && password === '') return setStatus('请输入密码', 'error')
  if (state.mode !== 'login' && password.length < PASSWORD_MIN) return setStatus(`密码至少 ${PASSWORD_MIN} 位`, 'error')
  setBusy(true)
  try {
    if (state.mode === 'login') {
      const result = await window.writerX.login(email, password)
      if (result.ok === false) throw new HubFailure(result.code, result.message)
      ensureHermesAdmission(result.status)
      setStatus('登录成功，正在进入…', 'ok')
    } else if (state.mode === 'register') {
      const nickname = $('nickname').value.trim()
      const result = await window.writerX.register({ email, code, password, nickname: nickname === '' ? undefined : nickname })
      if (result.ok === false) throw new HubFailure(result.code, result.message)
      ensureHermesAdmission(result.status)
      setStatus('注册成功，正在进入…', 'ok')
    } else {
      const result = await window.writerX.resetPassword({ email, code, newPassword: password })
      if (result.ok === false) throw new HubFailure(result.code, result.message)
      switchMode('login')
      setStatus('密码已重置，用新密码登录', 'ok')
    }
  } catch (error) {
    const verb = state.mode === 'login' ? '登录' : state.mode === 'register' ? '注册' : '重置'
    setStatus(`${verb}失败：${describe(error)}`, 'error')
  } finally {
    setBusy(false)
  }
}

function ensureHermesAdmission(status) {
  const access = status?.hermesAccess
  if (access?.allowed === true) return
  if (access?.reason === 'closed') {
    throw new HubFailure('HERMES_ACCESS_CLOSED', 'Hermes 目前暂未开放，请稍后再试。')
  }
  if (access?.reason === 'not_allowlisted') {
    throw new HubFailure('HERMES_ACCESS_DENIED', 'Hermes 目前仅对受邀账号开放，当前账号尚未获得资格。')
  }
  throw new HubFailure('HERMES_ACCESS_UNAVAILABLE', '暂时无法核验 Hermes 使用资格，请检查网络后重试。')
}

/** A Hub refusal or transport failure carrying the contract's error code. */
class HubFailure extends Error {
  constructor(code, message) {
    super(message ?? code)
    this.code = code
  }
}

/** One line a person can act on, for any error the bridge hands back. */
function describe(error) {
  return error instanceof HubFailure ? humanError(error.code, error.message) : humanError('NETWORK', String(error?.message ?? error))
}

/** Turn a Hub/transport error into one line a person can act on. */
function humanError(code, message) {
  switch (code) {
    case 'NETWORK':
    case 'BAD_RESPONSE':
      return '连不上 WriterX 服务器，请检查网络后重试'
    case 'RATE_LIMITED':
      return '操作太频繁，请稍后再试'
    case 'AUTH_FAILED':
      return '邮箱或密码不对'
    case 'LLM_LOGIN_REQUIRED':
    case 'LLM_SESSION_EXPIRED':
      return '登录已过期，请重新登录'
    default: {
      // Hub messages arrive as "CODE: text"; people only need the text.
      const text = (message ?? '').replace(new RegExp(`^${code}:\\s*`), '').trim()
      return text || '出了点问题，请稍后再试'
    }
  }
}

/** Back here because the workbench could not be opened (the shell puts `notice=workbench` in the address). */
function showReturnNotice() {
  if (new URLSearchParams(location.search).get('notice') === 'workbench') setStatus('工作台没能打开，请重新登录再试', 'error')
}

/** On open: if the startup handshake with the Hub failed, say so plainly. */
async function showStartupState() {
  try {
    const result = await window.writerX.status()
    const status = result.ok === false ? null : result.status
    if (status?.loggedIn && status.hermesAccess?.allowed !== true) {
      try {
        ensureHermesAdmission(status)
      } catch (error) {
        setStatus(describe(error), 'error')
      }
    } else if (status?.offline) {
      setStatus(humanError(status.offline.code, status.offline.message), 'error')
    }
  } catch {
    // The bridge is unavailable only outside the shell (opening the file directly).
  }
}

/** `rgb(a)` → `#rrggbb` (Electron's overlay wants hex; alpha is dropped). */
function toHex(color) {
  const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(color)
  if (m === null) return color
  return '#' + [m[1], m[2], m[3]].map(v => Number(v).toString(16).padStart(2, '0')).join('')
}

/** Keep the OS window controls on this page's palette (light/dark by the in-app preference). */
function syncTitleBar() {
  const bridge = window.writerXHermes
  if (bridge?.setTitleBarOverlay === undefined) return
  const dark = document.documentElement.dataset.theme === 'dark'
  bridge.setTitleBarOverlay({ color: toHex(getComputedStyle(document.body).backgroundColor), symbolColor: dark ? '#c8ccd2' : '#3d4249' })
}

$('to-register').addEventListener('click', () => switchMode('register'))
$('to-reset').addEventListener('click', () => switchMode('reset'))
$('to-login').addEventListener('click', () => switchMode('login'))
$('back-login').addEventListener('click', () => switchMode('login'))
$('send-code').addEventListener('click', onSendCode)
$('form').addEventListener('submit', onSubmit)
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', syncTitleBar)
switchMode('login')
syncTitleBar()
showReturnNotice()
showStartupState()

// Tell the shell this page has painted, and where its mark sits, so the
// opening (if it is covering the window) lands its mark on this one.
requestAnimationFrame(() => requestAnimationFrame(() => {
  const bridge = window.writerXHermes
  if (typeof bridge?.surfaceReady !== 'function') return
  const box = document.querySelector('.logo')?.getBoundingClientRect()
  const mark = box !== undefined && box.width > 0 ? { x: box.left, y: box.top, width: box.width, height: box.height } : undefined
  void bridge.surfaceReady(mark === undefined ? {} : { mark }).catch(() => {})
}))
