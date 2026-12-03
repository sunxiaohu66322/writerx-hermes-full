// The opening's timeline: which moment of the scene to draw, and how far the
// startup ring is lit, as pure functions of the clock. The opening page loads
// this as a classic script (global `OpeningTimeline`); the node tests evaluate it
// in a sandbox the same way.
;(function (root) {
  'use strict'

  /** Moments of the intro, in intro time (ms). */
  const MOMENTS = Object.freeze({
    converge: 650, // characters start streaming toward the mark
    lock: 2350, // the character mark starts condensing into the crisp icon
    lockMs: 450,
    word: 2500, // the wordmark starts writing itself in
    wordMs: 650,
    typing: 2900, // the stage line starts typing
    detail: 3100, // the detail line and the timer appear
    composed: 3150, // everything is in place: the waiting loop runs from here
  })
  /** The reveal: the workbench opens from the mark, the mark flies to its place. */
  const OUTRO_MS = 1000
  /** Still scenes (setting off, or the system asks for less motion) only fade. */
  const STILL_OUTRO_MS = 220
  /** A skip jumps to the composed scene within this. */
  const SKIP_MS = 350
  /** Brief and still scenes fade in; the full intro brings its own entrance. */
  const ENTER_MS = 320

  /**
   * Progress bands per startup phase the shell reports: [from, to, time constant ms].
   * How long a phase takes is unknown (a warm engine starts in seconds, a first start
   * can take half a minute), so the ring approaches each band's end and never claims it.
   */
  const BANDS = Object.freeze({
    prepare: [0, 0.08, 1200],
    python: [0.08, 0.3, 8000],
    engine: [0.3, 0.36, 1200],
    starting: [0.36, 0.86, 6000],
    opening: [0.86, 0.97, 900],
  })

  const clamp = (value, low = 0, high = 1) => Math.min(high, Math.max(low, value))

  /**
   * One opening's timeline.
   * @param {'full'|'brief'|'still'} mode - full plays the intro; brief starts composed; still never moves.
   */
  function createTimeline(mode) {
    const still = mode === 'still'
    const outroMs = still ? STILL_OUTRO_MS : OUTRO_MS
    // Intro time is piecewise linear in the clock: a skip speeds it up.
    let points = [{ at: 0, tau: mode === 'full' ? 0 : MOMENTS.composed, rate: 1 }]
    let revealAt = null
    let target = null

    const tau = clock => {
      let point = points[0]
      for (const next of points) if (next.at <= clock) point = next
      return point.tau + (clock - point.at) * point.rate
    }

    /** Reach the composed scene within `ms`; returns the clock at which it is composed. */
    function catchUp(clock, ms) {
      const now = tau(clock)
      if (now >= MOMENTS.composed) return clock
      const last = points[points.length - 1]
      // A catch-up already finishing sooner stays as it is.
      if (last.tau === MOMENTS.composed && last.rate === 1 && last.at > clock && last.at <= clock + ms) return last.at
      points = points.filter(point => point.at <= clock)
      points.push({ at: clock, tau: now, rate: (MOMENTS.composed - now) / ms }, { at: clock + ms, tau: MOMENTS.composed, rate: 1 })
      return clock + ms
    }

    /** The clock at which intro time reaches `value` (the inverse of `tau`). */
    const whenTau = value => {
      for (let index = 0; index < points.length; index++) {
        const point = points[index], next = points[index + 1]
        if (value <= point.tau) return point.at
        const reach = point.at + (value - point.tau) / point.rate
        if (next === undefined || reach <= next.at) return reach
      }
      return Infinity
    }

    /**
     * When the reveal starts: once the surface is ready and the intro has played to the end.
     * The full intro is never cut short for a fast start; a skip is the author's choice.
     */
    const outroAt = () => revealAt === null ? null : still ? revealAt : Math.max(revealAt, whenTau(MOMENTS.composed))

    return {
      mode,
      outroMs,
      tau,
      whenTau,
      /** The author pressed a key or clicked during the intro: jump to the composed scene (and, if the surface is ready, on to it). */
      skip(clock) {
        if (!still && tau(clock) < MOMENTS.composed) catchUp(clock, SKIP_MS)
      },
      /**
       * The surface underneath is ready: open it once the intro has played. The first call wins.
       * @param target - where the mark lands ({ x, y, width, height } in window pixels), or null.
       * @returns the clock at which the reveal starts (as things stand; a skip can bring it forward).
       */
      reveal(clock, nextTarget = null) {
        if (revealAt === null) {
          revealAt = clock
          target = nextTarget
        }
        return outroAt()
      },
      revealing: () => revealAt !== null,
      target: () => target,
      /** 0 until the reveal starts, then up to 1. */
      outro(clock) { const at = outroAt(); return at === null ? 0 : clamp((clock - at) / outroMs) },
      /** The overlay can go. */
      done(clock) { const at = outroAt(); return at !== null && clock >= at + outroMs },
      /** Opacity of the scene as it first appears. */
      enter(clock) { return mode === 'full' ? 1 : clamp(clock / ENTER_MS) },
    }
  }

  /**
   * How much of the ring is lit: monotonic over the phases the shell reported.
   * @param clock - now.
   * @param phases - [{ phase, at }] in arrival order (at = the clock it arrived).
   */
  function progressAt(clock, phases) {
    let value = 0
    for (let index = 0; index < phases.length; index++) {
      if (phases[index].at > clock) break
      const band = BANDS[phases[index].phase]
      if (band === undefined) continue
      const [from, to, constant] = band
      const until = index + 1 < phases.length ? phases[index + 1].at : clock
      const span = Math.max(0, Math.min(clock, until) - phases[index].at)
      value = Math.max(value, from + (to - from) * (1 - Math.exp(-span / constant)))
    }
    return value
  }

  /** Which way to play: the setting, but never against the system's request for less motion. */
  function resolveMode({ setting, variant, reducedMotion }) {
    if (setting === 'off' || reducedMotion) return 'still'
    // The full intro belongs to launching the app; signing in or reconnecting is not a launch.
    if (setting === 'brief' || variant !== 'launch') return 'brief'
    return 'full'
  }

  const api = Object.freeze({ MOMENTS, OUTRO_MS, STILL_OUTRO_MS, SKIP_MS, ENTER_MS, BANDS, clamp, createTimeline, progressAt, resolveMode })
  root.OpeningTimeline = api
})(globalThis)
