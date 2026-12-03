/**
 * 启动公告，照 WriterX 的做法：服务端一条当前公告（`GET /api/v1/startup-notice`，请求带
 * `product=hermes`，服务端按产品区分之前读到的就是 WriterX 那条），每次启动取一次、不记已读——
 * 点「我知道了」只关这一次，下次启动照样显示当前公告。读不到、超时、格式不对、后台关着，都不显示。
 *
 * 工作台在开场动画（千字归一）底下先画好，公告要等开场收起才交给它：弹窗既不会被开场盖着，
 * 也不会在开场揭开时露出半截。
 */

/** 与服务端、WriterX 桌面端同一套上限。 */
export const STARTUP_NOTICE_LIMITS = Object.freeze({ title: 100, content: 12000 })

/**
 * Check one Hub answer the way the WriterX desktop does: `configured` is a boolean, `announcement`
 * is given (null when the notice is switched off) and, when present, has a non-empty title and body
 * within the limits. An announcement on a notice that was never configured is a broken answer, not
 * something to show.
 * @param {unknown} value - the answer's `data`.
 * @returns {{ title: string, content: string } | null} the announcement to show, or null when there is none.
 * @throws {Error} when the answer is malformed.
 */
export function parseStartupNotice(value) {
  if (value === null || typeof value !== 'object' || typeof value.configured !== 'boolean' || !('announcement' in value)) {
    throw new Error('公告响应不完整')
  }
  const item = value.announcement
  if (item === null) return null
  if (typeof item !== 'object' || typeof item.title !== 'string' || typeof item.content !== 'string') {
    throw new Error('公告格式暂不可用')
  }
  const title = item.title.trim()
  const content = item.content.trim()
  if (!value.configured || title === '' || content === ''
    || [...title].length > STARTUP_NOTICE_LIMITS.title || [...content].length > STARTUP_NOTICE_LIMITS.content) {
    throw new Error('公告内容暂不可用')
  }
  return { title, content }
}

/**
 * This launch's announcement: fetched once, on first request; handed over only once the window is
 * clear of the opening; withheld for the rest of the launch after the author dismisses it. A failed
 * read shows nothing and is not retried until the next launch.
 * @param {object} deps
 * @param {() => Promise<unknown>} deps.fetch - the Hub's raw answer (`hub.startupNotice`).
 * @param {() => Promise<void>} deps.whenSurfaceClear - resolves once no opening covers the window.
 */
export function createStartupNotice({ fetch, whenSurfaceClear }) {
  let pending = null
  let dismissed = false
  return {
    /** @returns {Promise<{ title: string, content: string } | null>} */
    async current() {
      if (dismissed) return null
      pending ??= Promise.resolve().then(fetch).then(parseStartupNotice).catch(() => null)
      const notice = await pending
      if (notice === null) return null
      await whenSurfaceClear()
      return dismissed ? null : notice
    },
    /** 「我知道了」: no more announcement in this launch. */
    dismiss() {
      dismissed = true
    },
  }
}
