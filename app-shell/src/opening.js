// The opening overlay: plays the scene over the window while WriterX starts,
// shows the startup stage the shell reports, and opens onto the surface
// underneath (sign-in or the workbench) when the shell says it is ready. It
// talks to the shell only through `openingHost` (opening-preload.cjs) and
// still runs without it, for previews and tests.
;(() => {
  'use strict'
  const { createTimeline, progressAt, resolveMode, MOMENTS } = globalThis.OpeningTimeline
  const host = globalThis.openingHost
  const params = new URLSearchParams(location.search)
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches
  const mode = resolveMode({ setting: params.get('opening'), variant: params.get('variant'), reducedMotion })
  if (mode === 'still') document.documentElement.dataset.still = ''

  const $ = id => document.getElementById(id)
  const dom = {
    scene: $('scene'), field: $('field'), fx: $('fx'), halo: $('halo'), logo: $('logo'), copy: $('copy'),
    wordmark: $('product-title'), glint: $('glint'), fly: $('fly'), edition: $('edition'), progress: $('progress'),
  }
  // Each launch deals the lines in a different order; ?seed= fixes it (previews and tests).
  const seed = Number.parseInt(params.get('seed') ?? '', 10)
  const scene = globalThis.OpeningScene.createScene(dom, { mode, seed: Number.isSafeInteger(seed) ? seed : Math.floor(Math.random() * 0x7fffffff) })
  const timeline = createTimeline(mode)
  const t0 = performance.now()
  const now = () => performance.now() - t0

  // ── what the shell reports ────────────────────────────────────────────────
  const status = { stage: $('stage-full').textContent, detail: $('detail').textContent, startedAt: Date.now() }
  const phases = [] // [{ phase, at }]: the ring's progress follows these
  let stageAt = 0 // when the current stage line arrived
  function applyStatus(next) {
    if (next === null || typeof next !== 'object') return
    if (typeof next.stage === 'string' && next.stage.trim() !== '' && next.stage !== status.stage) {
      status.stage = next.stage
      stageAt = now()
      $('stage-full').textContent = next.stage
    }
    if (typeof next.detail === 'string' && next.detail.trim() !== '') status.detail = next.detail
    if (typeof next.startedAt === 'number' && Number.isFinite(next.startedAt)) status.startedAt = next.startedAt
    if (typeof next.phase === 'string' && phases.at(-1)?.phase !== next.phase) phases.push({ phase: next.phase, at: now() })
  }
  if (typeof host?.status === 'function') void host.status().then(applyStatus).catch(() => {})
  if (typeof host?.onStage === 'function') host.onStage(applyStatus)

  /** Only a well-formed rectangle inside the window is a landing place for the mark. */
  function landing(target) {
    if (target === null || typeof target !== 'object') return null
    const { x, y, width, height } = target
    const ok = [x, y, width, height].every(value => typeof value === 'number' && Number.isFinite(value))
      && width >= 8 && height >= 8 && width <= 400 && height <= 400 && x > -width && y > -height && x < innerWidth && y < innerHeight
    return ok ? { x, y, width, height } : null
  }
  if (typeof host?.onReveal === 'function') host.onReveal(info => { timeline.reveal(now(), landing(info?.target)) })

  // A key or a click during the intro jumps to the composed scene (it never opens the workbench early).
  const skip = () => { timeline.skip(now()) }
  addEventListener('keydown', skip)
  addEventListener('pointerdown', skip)

  // ── the window controls follow the scene's palette ────────────────────────
  function syncTitleBar() {
    if (typeof host?.setTitleBarOverlay !== 'function') return
    const dark = document.documentElement.dataset.theme === 'dark'
    void host.setTitleBarOverlay({ color: dark ? '#0b0f16' : '#f5f2eb', symbolColor: dark ? '#dfe7f2' : '#2a3342' })
  }
  syncTitleBar()
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    // login-theme.js has already flipped data-theme on <html>.
    scene.retheme(); syncTitleBar()
  })
  addEventListener('resize', () => { scene.layout() })

  // ── text ──────────────────────────────────────────────────────────────────
  function drawText(clock, tau) {
    // The line types out once the intro reaches it, and again for each new stage.
    const typingFrom = timeline.whenTau(MOMENTS.typing)
    const from = Math.max(typingFrom, stageAt)
    const typed = mode === 'still' ? status.stage.length : Math.max(0, Math.floor((clock - from) / 32))
    const line = status.stage.slice(0, Math.min(typed, status.stage.length))
    if ($('stage').textContent !== line) $('stage').textContent = line
    $('caret').style.opacity = clock >= typingFrom && Math.floor(clock / 520) % 2 === 0 ? '1' : '0'
    const meta = mode === 'full' ? Math.min(1, Math.max(0, (tau - MOMENTS.detail) / 300)) : 1
    const detail = meta > 0 ? status.detail : ''
    if ($('detail').textContent !== detail) $('detail').textContent = detail
    document.querySelector('.meta').style.opacity = String(meta)
    const seconds = Math.max(0, Math.floor((Date.now() - status.startedAt) / 1000))
    const clockText = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`
    if ($('elapsed').textContent !== clockText) $('elapsed').textContent = clockText
    const slow = $('slow-note')
    slow.classList.toggle('visible', seconds >= 10 && !timeline.revealing())
    if (seconds >= 30) slow.textContent = '仍在加载本地写作引擎。新安装包含较多写作组件，请保持窗口开启；完成后会自动进入工作台。'
  }

  // ── the loop ──────────────────────────────────────────────────────────────
  let lastDraw = -Infinity, lastFrame = -Infinity, frozen = false, finished = false
  let measured = 0, slow = 0
  function render(clock) {
    const tau = timeline.tau(clock)
    const outro = timeline.outro(clock)
    scene.draw({ tau, outro, progress: progressAt(clock, phases), target: timeline.target(), enter: timeline.enter(clock), done: timeline.done(clock) })
    drawText(clock, tau)
    return { tau, outro }
  }
  function tick() {
    if (frozen || finished) return
    const clock = now()
    const tau = timeline.tau(clock), outro = timeline.outro(clock)
    // Waiting for the engine is calm: thirty frames a second is plenty.
    const waiting = tau >= MOMENTS.composed && outro === 0
    if (!document.hidden && !(waiting && clock - lastDraw < 30)) {
      // A machine that cannot hold the intro's frame rate gets the lighter scene.
      if (mode !== 'still' && tau < MOMENTS.composed && Number.isFinite(lastFrame)) {
        measured += 1; if (clock - lastFrame > 28) slow += 1
        if (measured === 40 && slow > 16) scene.lowerQuality()
      }
      render(clock)
      lastDraw = clock
    }
    lastFrame = clock
    if (timeline.done(clock)) {
      finished = true
      if (typeof host?.finished === 'function') host.finished()
      return
    }
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)

  // Test seam: draw any moment exactly (the loop stops). Previews and the page smoke use it.
  globalThis.__opening = Object.freeze({
    mode,
    clock: now,
    quotes: () => scene.quotes(),
    renderAt(clock) { frozen = true; return render(clock) },
    reveal(clock, target) { return timeline.reveal(clock, landing(target)) },
    skip(clock) { timeline.skip(clock) },
    stage(next, clock) { applyStatus(next); if (typeof clock === 'number') { stageAt = clock; if (phases.length > 0) phases[phases.length - 1].at = clock } },
  })
})()
