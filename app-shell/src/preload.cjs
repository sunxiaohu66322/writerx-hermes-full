// Preload bridge: the WriterX surface the login page (and later the product
// UI) calls. All Hub traffic stays in the main process; the renderer only
// sees these plain IPC promises.
const { contextBridge, ipcRenderer } = require('electron')

/**
 * One `--name=value` switch the shell put on this page's command line
 * (main.js createWindow, webPreferences.additionalArguments); '' when absent.
 * The sandbox reads no files, so the running release arrives this way.
 */
function shellArgument(name) {
  const prefix = `--${name}=`
  const found = process.argv.find(arg => typeof arg === 'string' && arg.startsWith(prefix))
  return found === undefined ? '' : found.slice(prefix.length)
}

/** The running build number; null when the shell has none (a development run). */
function shellBuild() {
  const text = shellArgument('writerx-hermes-build')
  const build = /^[1-9][0-9]{0,15}$/.test(text) ? Number(text) : NaN
  return Number.isSafeInteger(build) ? build : null
}

contextBridge.exposeInMainWorld('writerX', {
  /** Current login/session status: { ready, loggedIn, user, session } */
  status: () => ipcRenderer.invoke('writerx:status'),
  /** Request an email verification code (purpose: register | reset). */
  sendCode: (email, purpose) => ipcRenderer.invoke('writerx:send-code', email, purpose),
  /** Log in with email + password; resolves to the new status. */
  login: (email, password) => ipcRenderer.invoke('writerx:login', email, password),
  /** Register with the email code flow; resolves to the new status. */
  register: (input) => ipcRenderer.invoke('writerx:register', input),
  /** Set a new password with the emailed reset code ({ email, code, newPassword }). */
  resetPassword: (input) => ipcRenderer.invoke('writerx:reset-password', input),
  /** Forget the account locally. */
  logout: () => ipcRenderer.invoke('writerx:logout'),
  /** Sign out and return from the workbench to account sign-in. */
  openLogin: () => ipcRenderer.invoke('writerx:open-login'),
  /** The Hub model catalog ({ enabled, models[], premium[] }; `{ force: true }` refetches). */
  catalog: (options) => ipcRenderer.invoke('writerx:catalog', options),
  /** Balance overview: { credits, dailyFreeLeft, premiumEnabled, tier, costs }. */
  quotaBalance: () => ipcRenderer.invoke('writerx:quota-balance'),
  /** Read-only estimate: { ok, willCharge, isEstimate?, billingMode?, ... }; final usage is settled by Hub. */
  quotaPreflight: (model, estimatedCalls, estimates) => ipcRenderer.invoke('writerx:quota-preflight', model, estimatedCalls, estimates),
  /** 账号同步: rotate the refresh token and pull the fresh entitlement; resolves the new status. */
  accountSync: () => ipcRenderer.invoke('writerx:account-sync'),
  /** Invalidation only: account facts are re-read, and no credential crosses this event. */
  onEntitlementsChanged: (callback) => {
    if (typeof callback !== 'function') return () => {}
    const listener = () => callback()
    ipcRenderer.on('writerx:entitlements-changed', listener)
    return () => ipcRenderer.removeListener('writerx:entitlements-changed', listener)
  },
  /**
   * 启动公告（WriterX 那条服务端公告）：这次启动要显示的 { title, content }，没有时为 null。
   * 开场收起之后才答复；读不到也是 null。
   */
  startupNotice: () => ipcRenderer.invoke('writerx:startup-notice'),
  /** 「我知道了」：这次启动不再显示公告；下次启动照常显示当前公告。 */
  dismissStartupNotice: () => ipcRenderer.invoke('writerx:startup-notice-dismissed'),
  /** Membership plans on sale: { salesEnabled, items[], message }. */
  paymentsPlans: () => ipcRenderer.invoke('writerx:payments-plans'),
  /** Create (or resume) the device's one WeChat order for a plan. */
  paymentsCreate: (planId, phone) => ipcRenderer.invoke('writerx:payments-create', planId, phone),
  /** The pending order brought up to date (poll); status null when none. */
  paymentsPending: () => ipcRenderer.invoke('writerx:payments-pending'),
  /** Cancel the pending order. */
  paymentsCancel: () => ipcRenderer.invoke('writerx:payments-cancel'),
  /** 积分包明细: { totalRemaining, packs: [{label, remaining, totalCount, expiresAt}] }. */
  packBalance: () => ipcRenderer.invoke('writerx:pack-balance'),
  /** 我的订单 (recent, read-only): { items: [...] }. */
  myOrders: () => ipcRenderer.invoke('writerx:my-orders'),
  /** 最近消耗 (7-day gateway metadata): { items: [...] }. */
  myUsage: () => ipcRenderer.invoke('writerx:my-usage'),
  /** 反馈工单：交一条 { kind, text, images: [{ bytes, mime }], attachDiag, screen, model } → { id, createdAt }. */
  feedbackSubmit: (input) => ipcRenderer.invoke('writerx:feedback-submit', input),
  /** 我的工单（新的在前）：cursor = 上一页最后一条的编号，null 是第一页 → { items, next }. */
  feedbackMine: (cursor) => ipcRenderer.invoke('writerx:feedback-mine', cursor ?? null),
  /** 自己提交的一张图 → { mime, bytes }. */
  feedbackImage: (id) => ipcRenderer.invoke('writerx:feedback-image', id),
  /** Open a web URL in the system browser (支付页兜底); resolves false for non-web URLs. */
  openExternal: (url) => ipcRenderer.invoke('writerx:open-external', url),
  /** 广场社区身份: { hasIdentity, nickname, banned, banReason }. */
  plazaMe: () => ipcRenderer.invoke('writerx:plaza-me'),
  /** 取/改笔名; resolves the accepted name. */
  plazaSetNickname: (nickname) => ipcRenderer.invoke('writerx:plaza-nickname', nickname),
  /** 评论即打分 → { ratingAvg, ratingCount } (一人一条，重发即改). */
  plazaComment: (id, content, rating) => ipcRenderer.invoke('writerx:plaza-comment', id, content, rating),
  /** 「有用」toggle → { voted, helpfulCount }. */
  plazaCommentHelpful: (commentId) => ipcRenderer.invoke('writerx:plaza-helpful', commentId),
  /** 一级回复 → the reply row. */
  plazaCommentReply: (commentId, content) => ipcRenderer.invoke('writerx:plaza-reply', commentId, content),
  /** 举报. */
  plazaCommentReport: (commentId, reason) => ipcRenderer.invoke('writerx:plaza-report', commentId, reason),
  /** 我的投稿: { items }. */
  plazaMine: () => ipcRenderer.invoke('writerx:plaza-mine'),
  /** 可信安装由主进程原子执行：意向 → Host 安装 → 完成回执；凭据不进入渲染层。 */
  plazaInstall: (id) => ipcRenderer.invoke('writerx:plaza-install', id),
  plazaSubmitBundle: (meta, zipBase64) => ipcRenderer.invoke('writerx:plaza-submit-bundle', meta, zipBase64),
  /** 选一个技能包 zip（主进程读盘）：{ zipBase64, fileName }；取消回 null。 */
  plazaPickZip: () => ipcRenderer.invoke('writerx:plaza-pick-zip'),

  // ── AI 配图（packages/shared/image-gen/README.md「桌面壳的桥」）：令牌与图库在主进程，这里只有记录和图片字节 ──
  /** 生图目录 { enabled, models, textCheck }（主进程缓存 5 分钟；{ force: true } 重取）。 */
  imageCatalog: (options) => ipcRenderer.invoke('writerx:image-catalog', options),
  /** 生图余额 { totalRemaining, held, available, packs }；读不到是出错，不是 0。 */
  imageBalance: () => ipcRenderer.invoke('writerx:image-balance'),
  /** 建任务（ImageCreateInput）→ ImageRecord；同一个 requestKey 重试拿回同一张。 */
  imageCreate: (input) => ipcRenderer.invoke('writerx:image-create', input),
  /** 这本书的图（新到旧）：{ bookDir, bookTitle? } → ImageRecord[]。 */
  imageList: (query) => ipcRenderer.invoke('writerx:image-list', query),
  /** 图片字节 { mime, data }：kind = thumb | preview | original。 */
  imageRead: (jobId, kind) => ipcRenderer.invoke('writerx:image-read', jobId, kind),
  /** 取消排队中的那张（返还张数）。 */
  imageCancel: (jobId) => ipcRenderer.invoke('writerx:image-cancel', jobId),
  /** 画好了没存下：马上再下载一次（不会再扣）；传「提交中」那一张的幂等键：马上再问一次 Hub（同一张，不会重复扣）。 */
  imageRetry: (jobId) => ipcRenderer.invoke('writerx:image-retry', jobId),
  /** 撤回说不准受理没有的「提交中」那一张（幂等键）：本机不再接着交 → { withdrawn: true }。 */
  imageWithdraw: (requestKey) => ipcRenderer.invoke('writerx:image-withdraw', requestKey),
  /** 删图库里的这张（放进书里的那一份不受影响）。 */
  imageRemove: (jobId) => ipcRenderer.invoke('writerx:image-remove', jobId),
  /** 记下这张放进书里了没有：state = done | offered | skipped。 */
  imageSetPlacement: (jobId, state) => ipcRenderer.invoke('writerx:image-placement', jobId, state),
  /** 另存为…（系统保存框）→ { saved }。 */
  imageSaveAs: (jobId) => ipcRenderer.invoke('writerx:image-save-as', jobId),
  /** 在图库中显示这张；不带任务号就打开图库文件夹。 */
  imageReveal: (jobId) => ipcRenderer.invoke('writerx:image-reveal', jobId),
  /** 复制图片到剪贴板。 */
  imageCopy: (jobId) => ipcRenderer.invoke('writerx:image-copy', jobId),
  /** 封面书名核对（不扣张数）：{ title, author } → ImageRecord（结果在 textCheck）。 */
  imageCheckText: (jobId, expected) => ipcRenderer.invoke('writerx:image-check-text', jobId, expected),
  /** 图库记录有变化时回调一项 ImageRecord（删除时 removed: true）；返回取消订阅的函数。 */
  onImageLibrary: (callback) => {
    if (typeof callback !== 'function') return () => {}
    const listener = (_event, record) => callback(record)
    ipcRenderer.on('writerx:image-library', listener)
    return () => ipcRenderer.removeListener('writerx:image-library', listener)
  },
})

contextBridge.exposeInMainWorld('writerXHermes', {
  /** The running version (「1.1.2」); '' when the shell did not say. */
  version: shellArgument('writerx-hermes-version'),
  /** The running build number (1046); null in a development run. */
  build: shellBuild(),
  /**
   * The page under the opening has painted: the opening may open onto it. `mark`
   * is where this page draws the WriterX mark ({ x, y, width, height } in window
   * pixels), so the opening's mark lands exactly there; omit it if there is none.
   */
  surfaceReady: (info) => ipcRenderer.invoke('writerx:surface-ready', info),
  /** Background result notice; main decides whether the window is out of focus. */
  notifyDecomposeTask: (input) => ipcRenderer.invoke('writerx:decompose-notify', input),
  /** Keep only active task polling responsive while the window is minimized. */
  setDecomposeBackgroundActive: (active) => ipcRenderer.invoke('writerx:decompose-background-active', active),
  /**
   * 生成期间电脑不睡眠：source 是 'sessions'（有会话在生成）、'style-distill'（风格蒸馏中）、'book-fetch'
   * （小说拆解、风格蒸馏正从书源逐章取正文）或 'rank-scan'（热榜风向在取榜、AI 解读），active 是开了还是停了。
   * 壳按来源计数，全部停下 60 秒后才放电脑去睡；页面重载、崩溃、换页时，这个页面报过的都作废。答 true 表示收下了。
   */
  setKeepAwake: (source, active) => ipcRenderer.invoke('writerx:keep-awake', source, active),
  /** Click on an OS task notice returns to this exact durable task. */
  onDecomposeTaskOpen: (callback) => {
    if (typeof callback !== 'function') return () => {}
    const listener = (_event, input) => callback(input)
    ipcRenderer.on('writerx:decompose-task-open', listener)
    return () => ipcRenderer.removeListener('writerx:decompose-task-open', listener)
  },
  /**
   * Keep the OS window-controls overlay on the page's palette: the product
   * title bar calls this with its rendered background/ink whenever the theme
   * flips. Colors are hex strings; resolves true when applied.
   */
  setTitleBarOverlay: (overlay) => ipcRenderer.invoke('writerx:titlebar-overlay', overlay),

  // ── 更新（实施规格 §9）：主进程的更新服务，答的都是原值 ──
  /** 更新状态快照 { supported, reason?, version, build, channel, phase, … }（开发版 supported 为 false）。 */
  updateState: () => ipcRenderer.invoke('writerx:update-get-state'),
  /** 快照有变化时回调（下载进度每秒最多两次）；返回取消订阅的函数。 */
  onUpdateState: (callback) => {
    if (typeof callback !== 'function') return () => {}
    const listener = (_event, snapshot) => callback(snapshot)
    ipcRenderer.on('writerx:update-state', listener)
    return () => ipcRenderer.removeListener('writerx:update-state', listener)
  },
  /**
   * 检查更新：问到服务器的答复（有新版本时下载已经开始）后回快照。{ startup: true } 是启动时的那一次：
   * 等开场收起再问，问不到不报错（关于页的「检查更新」照旧把失败说出来）。
   */
  checkForUpdates: (options) => ipcRenderer.invoke('writerx:update-check', { startup: options?.startup === true }),
  /** 参与测试版：'stable' | 'beta'，写进设置并重新检查；回快照。 */
  setUpdateChannel: (channel) => ipcRenderer.invoke('writerx:update-set-channel', channel),
  /** 立即重启会中断什么：{ active, tasks: [{ kind, count }] }。 */
  inspectRestart: () => ipcRenderer.invoke('writerx:update-inspect-restart'),
  /** 立即重启：{ confirmed } 是作者同意中断正在跑的任务；回 { ok, code?, tasks? }。 */
  restartToUpdate: (options) => ipcRenderer.invoke('writerx:update-restart', { confirmed: options?.confirmed === true }),
  /** 自检：{ ok, summary, problems: [{ code, text }], repairable }。 */
  runSelfCheck: () => ipcRenderer.invoke('writerx:update-self-check'),
  /** 诊断信息全文（不含书稿和用户名），主进程同时放进剪贴板。 */
  copyDiagnostics: () => ipcRenderer.invoke('writerx:update-copy-diagnostics'),
  /** 保存诊断文件：{ ok }；关掉保存框是 { ok: false }，写不进去带 code。 */
  saveDiagnostics: () => ipcRenderer.invoke('writerx:update-save-diagnostics'),
  /** 这次启动留下的提示 [{ kind: 'updated' | 'ready' | 'rolled-back' | 'repaired', text }]，开场收起后才答复，每条只给一次。 */
  takeUpdateNotices: () => ipcRenderer.invoke('writerx:update-take-notices'),
  /** 去下载：用系统浏览器打开要手动下载的那个整包。 */
  openManualDownload: () => ipcRenderer.invoke('writerx:update-open-manual'),
})
