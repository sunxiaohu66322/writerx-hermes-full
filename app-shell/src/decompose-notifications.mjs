// Narrow notification bridge: fixed product copy, no HTML/paths/commands from a renderer.
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u
const RESULTS = new Set(['completed', 'failed', 'paused'])

export function parseDecomposeNotice(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)
    || typeof value.taskId !== 'string' || !ID.test(value.taskId)
    || typeof value.sessionId !== 'string' || !ID.test(value.sessionId)
    || !RESULTS.has(value.status) || !Number.isSafeInteger(value.updatedAt) || value.updatedAt < 0
    || typeof value.title !== 'string') return null
  const title = Array.from(value.title.replace(/[\u0000-\u001f\u007f]/gu, ' ').trim()).slice(0, 100).join('') || '小说'
  return { taskId: value.taskId, sessionId: value.sessionId, status: value.status, updatedAt: value.updatedAt, title }
}

/** OS notices supplement, never replace, the persistent in-app reminder. */
export function createDecomposeNotifications({ Notification, getWindow }) {
  const shown = new Set()
  const live = new Set()
  return {
    setActive(active) {
      if (typeof active !== 'boolean') return false
      const window = getWindow()
      if (!window || window.isDestroyed()) return false
      // Only while a task is active: Chromium must not freeze progress polling
      // on minimize. Idle windows immediately return to normal throttling.
      try { window.webContents.setBackgroundThrottling(!active); return true } catch { return false }
    },
    notify(raw) {
      const input = parseDecomposeNotice(raw)
      const window = getWindow()
      if (!input || !window || window.isDestroyed() || (window.isFocused() && !window.isMinimized())) return false
      const key = `${input.taskId}:${input.status}:${input.updatedAt}`
      if (shown.has(key)) return false
      try {
        if (!Notification.isSupported()) return false
        const title = input.status === 'completed' ? 'WriterX · 小说拆书已完成'
          : input.status === 'paused' ? 'WriterX · 小说拆书已暂停' : 'WriterX · 小说拆书暂未完成'
        const body = `《${input.title}》${input.status === 'completed' ? '的报告已保存，点击查看。' : '的进度已保留，点击查看任务。'}`
        const notice = new Notification({ title, body })
        if (live.size >= 20) {
          const oldest = live.values().next().value
          try { oldest?.close() } catch {}
          live.delete(oldest)
        }
        live.add(notice)
        notice.on('close', () => { live.delete(notice) })
        notice.on('failed', () => { live.delete(notice) })
        notice.on('click', () => {
          const current = getWindow()
          if (!current || current.isDestroyed()) return
          if (current.isMinimized()) current.restore()
          current.show()
          current.focus()
          current.webContents.send('writerx:decompose-task-open', { taskId: input.taskId, sessionId: input.sessionId })
        })
        notice.show()
        shown.add(key)
        if (shown.size > 128) shown.delete(shown.values().next().value)
        return true
      } catch { return false }
    },
    dispose() {
      this.setActive(false)
      for (const notice of live) { try { notice.close() } catch {} }
      live.clear()
      shown.clear()
    },
  }
}
