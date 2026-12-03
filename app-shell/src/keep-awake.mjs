// 生成期间电脑不睡眠（照 WriterX src-tauri/src/keep_awake.rs）。
//
// 写一章、跑一轮长对话、拆一本书，常常要十几分钟。作者走开后，电脑按电源设置自动睡过去，生成就断了。
// 有活在跑时，向系统登记「别自动休眠」：Electron powerSaveBlocker 的 prevent-app-suspension。
// 屏幕照常按设置关，合盖、手动睡眠也照常。
// Windows 上它登记的是「执行」类电源请求（powercfg /requests 里能看到，原因写 Electron）。按微软文档，
// 传统睡眠（S3）的机器上这一类同时挡住无人操作时的自动睡眠；现代待机（S0）的机器上挡不挡得住，没有实测。
// WriterX 登记的是「系统」加「执行」两类，Electron 没有只登记「系统」的选项。
//
// 规矩：
// - 按来源记。页面报「会话在生成」「风格蒸馏」「从书源取正文」（小说拆解、风格蒸馏联网取材逐章取章那一段）
//   「热榜风向」（取榜、AI 解读），后台拆书走拆书原来那条 IPC。同一页面的同一来源重复报，只算一个。
// - 最后一个来源结束 60 秒后才撤销：两轮之间、章与章之间那几秒空档，不让系统趁机睡下。
// - 页面重载、崩溃、换页：它报过的全部作废（clear），免得电脑永远不睡。新页面会重新报。
// - 窗口关闭（stop）、应用退出（dispose）：立即撤销，不等 60 秒。
//
// 纯模块：powerSaveBlocker、定时器、时钟都由调用方传入，测试里换成假的。

/** 最后一个来源结束后，还挡多久。 */
export const KEEP_AWAKE_GRACE_MS = 60_000

/** 页面经 writerx:keep-awake 能报的来源：有会话在生成、风格蒸馏中、正从书源逐章取正文、热榜风向在取榜或解读。 */
export const PAGE_SOURCES = Object.freeze(['sessions', 'style-distill', 'book-fetch', 'rank-scan'])

/** 认得的全部来源；后台拆书（decompose）由主进程从拆书那条 IPC 记上。 */
export const KEEP_AWAKE_SOURCES = Object.freeze([...PAGE_SOURCES, 'decompose'])

/** 页面报的来源是不是认得的那几个。 */
export function isPageSource(value) {
  return typeof value === 'string' && PAGE_SOURCES.includes(value)
}

const SYSTEM_CLOCK = Object.freeze({
  now: () => Date.now(),
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: handle => { clearTimeout(handle) },
})

const validOwner = owner => Number.isSafeInteger(owner) || (typeof owner === 'string' && owner !== '')
const messageOf = error => error instanceof Error ? error.message : String(error)

/** 持有了多久，写进日志用：「45 s」「12 min」。 */
function heldFor(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000))
  return seconds < 120 ? `${seconds} s` : `${Math.round(seconds / 60)} min`
}

/**
 * @param {object} options
 * @param {{ start(type: string): number, stop(id: number): unknown }} options.powerSaveBlocker Electron 的 powerSaveBlocker
 * @param {{ now(): number, setTimeout(run: () => void, ms: number): unknown, clearTimeout(handle: unknown): void }} [options.clock]
 * @param {number} [options.graceMs] 最后一个来源结束后还挡多久
 * @param {(line: string) => void} [options.log] 写一行到 server.log
 */
export function createKeepAwake({ powerSaveBlocker, clock = SYSTEM_CLOCK, graceMs = KEEP_AWAKE_GRACE_MS, log = () => {} }) {
  // 谁报了什么：页面（webContents 的 id）→ 它开着的来源。
  const owners = new Map()
  // 正在挡着：{ id, since }；没挡是 null。
  let blocker = null
  let releaseTimer = null
  let releaseAt = null
  let disposed = false

  const busy = () => owners.size > 0
  const sources = () => [...new Set([...owners.values()].flatMap(set => [...set]))].sort()

  function cancelRelease() {
    if (releaseTimer !== null) clock.clearTimeout(releaseTimer)
    releaseTimer = null
    releaseAt = null
  }

  function hold() {
    if (blocker !== null) return
    try {
      blocker = { id: powerSaveBlocker.start('prevent-app-suspension'), since: clock.now() }
      log(`keep-awake: holding off idle sleep (${sources().join(', ')})`)
    } catch (error) {
      // 挡不住也不影响生成；下次来源有变化时再试。
      log(`keep-awake: could not hold off idle sleep: ${messageOf(error)}`)
    }
  }

  function release(why) {
    cancelRelease()
    if (blocker === null) return
    const { id, since } = blocker
    blocker = null
    try {
      powerSaveBlocker.stop(id)
    } catch (error) {
      log(`keep-awake: could not release: ${messageOf(error)}`)
      return
    }
    log(`keep-awake: released (${why}; held ${heldFor(clock.now() - since)})`)
  }

  /** 来源有变化后：有活就挡着；没活了，过一阵再放。 */
  function settle() {
    if (busy()) {
      cancelRelease()
      hold()
      return
    }
    if (blocker === null || releaseTimer !== null) return
    releaseAt = clock.now() + graceMs
    releaseTimer = clock.setTimeout(() => {
      releaseTimer = null
      releaseAt = null
      if (!busy()) release('idle')
    }, graceMs)
  }

  return {
    /**
     * 记下一个来源开了或停了。重复报同一个状态不会重复计。
     * @param {number | string} owner 报的那个页面（webContents 的 id）
     * @param {string} source KEEP_AWAKE_SOURCES 之一
     * @param {boolean} active
     * @returns {boolean} 收下了没有（来源不认得、参数不对、已退出时是 false）
     */
    set(owner, source, active) {
      if (disposed || !validOwner(owner) || !KEEP_AWAKE_SOURCES.includes(source) || typeof active !== 'boolean') return false
      const current = owners.get(owner)
      if (active) {
        if (current === undefined) owners.set(owner, new Set([source]))
        else current.add(source)
      } else if (current !== undefined) {
        current.delete(source)
        if (current.size === 0) owners.delete(owner)
      }
      settle()
      return true
    },
    /** 这个页面没了（重载、崩溃、换页）：它报过的都作废；别的来源都停了就照常过 60 秒再放。 */
    clear(owner) {
      if (disposed || !owners.delete(owner)) return
      settle()
    },
    /** 窗口关了：全部作废，立即放电脑去睡。 */
    stop() {
      owners.clear()
      release('window closed')
    },
    /** 应用退出：立即撤销，之后的上报一律不收。 */
    dispose() {
      if (disposed) return
      disposed = true
      owners.clear()
      release('quit')
    },
    /** 现在的样子（测试、排查用）。 */
    state() {
      return { holding: blocker !== null, sources: sources(), since: blocker?.since ?? null, releaseAt }
    },
  }
}
