// The opening scene, 千字归一: lines from web novels drift past at three depths;
// some of them come apart, character by character, and stream into the WriterX
// mark and a ring around it; the crisp icon condenses out of them and the name
// writes itself in. While the engine starts, the ring's characters light up with
// the real progress and the other lines keep drifting past; when the surface
// underneath is ready, it opens from the mark and the mark flies to its place on
// that surface. Every frame is drawn from the state it is given (see
// opening-timeline.js), so any moment can be drawn again exactly — replays,
// tests, screenshots.
;(function (root) {
  'use strict'

  const { MOMENTS, clamp } = root.OpeningTimeline

  // Lines web novels made famous, and the classic lines they love to quote. Each
  // launch deals them in a different order. Short lines only, with no titles or
  // authors: the scene shows them, it does not cite them.
  const QUOTES = Object.freeze([
    '三十年河东，三十年河西，莫欺少年穷！',
    '我命由我不由天！',
    '斗之力，三段！',
    '天不生我李淳罡，剑道万古如长夜。',
    '剑来！',
    '天地不仁，以万物为刍狗。',
    '顺为凡，逆则仙，只在心中一念间。',
    '我若要有，天不可无。我若要无，天不许有！',
    '一念成沧海，一念化桑田。',
    '魔前一叩三千年，回首凡尘不做仙。',
    '举头三尺无神明，掌心三寸是人间。',
    '我要这天，再遮不住我眼，要这地，再埋不了我心。',
    '大墟的祖训说，天黑，别出门。',
    '一粒尘可填海，一根草斩尽日月星辰。',
    '登天路，踏歌行，弹指遮天。',
    '在破败中崛起，在寂灭中复苏。',
    '朝闻道，夕死可矣。',
    '大鹏一日同风起，扶摇直上九万里。',
    '十步杀一人，千里不留行。',
    '仰天大笑出门去，我辈岂是蓬蒿人。',
    '满堂花醉三千客，一剑霜寒十四州。',
    '黄沙百战穿金甲，不破楼兰终不还。',
    '长风破浪会有时，直挂云帆济沧海。',
    '醉里挑灯看剑，梦回吹角连营。',
    '我自横刀向天笑，去留肝胆两昆仑。',
    '会当凌绝顶，一览众山小。',
    '天生我材必有用。',
    '天若有情天亦老。',
  ])
  const PAUSES = new Set('，。！？；：、')
  const CHARS = [...new Set(QUOTES.join(''))]
  const LINES = QUOTES.map(quote => [...quote].map(ch => CHARS.indexOf(ch)))
  const MARK_BOX = 300 // the character mark is drawn this large, then condenses to the icon
  const MARK_STEP = 7
  const LOGO = 132 // the crisp icon
  const RING = 132 // characters in the ring
  const PITCH = 0.92 // characters along a line sit this many glyph sizes apart
  const TYPE_MS = 20 // a line types itself in, a character at a time
  const FRESH_MS = 260 // and each new character glows for a moment, like fresh ink
  const SHORT = 13 // lines this short read whole beside the mark
  const FADE = 50 // a line passing behind the mark fades over this many pixels
  const GLYPH_FONT = '"KaiTi","楷体","STKaiti","Kaiti SC","AR PL UKai CN","Noto Serif SC","SimSun",serif'

  const ease = t => t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2
  const easeOut = t => 1 - Math.pow(1 - t, 3)
  const easeIn = t => t * t
  const lerp = (a, b, t) => a + (b - a) * t
  function random(seed) {
    return () => {
      seed |= 0; seed = seed + 0x6D2B79F5 | 0
      let t = Math.imul(seed ^ seed >>> 15, 1 | seed)
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t
      return ((t ^ t >>> 14) >>> 0) / 4294967296
    }
  }
  function shuffle(list, rnd) {
    for (let i = list.length - 1; i > 0; i--) {
      const k = Math.floor(rnd() * (i + 1))
      ;[list[i], list[k]] = [list[k], list[i]]
    }
    return list
  }

  /** Each character drawn once into a sheet; lines and particles copy from it. */
  function atlas(color) {
    const cell = 64, cols = 32, rows = Math.ceil(CHARS.length / cols)
    const canvas = document.createElement('canvas')
    canvas.width = cols * cell; canvas.height = rows * cell
    const g = canvas.getContext('2d')
    g.fillStyle = color; g.textAlign = 'center'; g.textBaseline = 'middle'
    g.font = `500 ${cell * 0.8}px ${GLYPH_FONT}`
    CHARS.forEach((ch, i) => g.fillText(ch, (i % cols + 0.5) * cell, (Math.floor(i / cols) + 0.55) * cell))
    return { canvas, cell, cols }
  }

  /**
   * A soft copy of a sheet for the near, out-of-focus lines: shrunk and
   * stretched back, which blurs for the cost of two copies (a blur filter is
   * far slower where the canvas has no GPU).
   */
  function softened(sheet) {
    const small = document.createElement('canvas')
    small.width = sheet.canvas.width / 4; small.height = sheet.canvas.height / 4
    const s = small.getContext('2d'); s.imageSmoothingQuality = 'high'
    s.drawImage(sheet.canvas, 0, 0, small.width, small.height)
    const canvas = document.createElement('canvas')
    canvas.width = sheet.canvas.width; canvas.height = sheet.canvas.height
    const g = canvas.getContext('2d'); g.imageSmoothingQuality = 'high'
    g.drawImage(small, 0, 0, canvas.width, canvas.height)
    return { canvas, cell: sheet.cell, cols: sheet.cols }
  }

  /** Points covering the W and the bar of the icon, relative to the icon's center. */
  function markPoints() {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = MARK_BOX
    const g = canvas.getContext('2d'), k = MARK_BOX / 1024
    g.strokeStyle = '#fff'; g.lineWidth = 92 * k; g.lineCap = 'round'; g.lineJoin = 'round'
    g.beginPath()
    ;[[268, 372], [372, 668], [484, 428], [596, 668], [700, 372]].forEach(([x, y], i) => i ? g.lineTo(x * k, y * k) : g.moveTo(x * k, y * k))
    g.stroke()
    g.fillStyle = '#fff'; g.beginPath()
    if (typeof g.roundRect === 'function') g.roundRect(746 * k, 366 * k, 44 * k, 306 * k, 22 * k)
    else g.rect(746 * k, 366 * k, 44 * k, 306 * k)
    g.fill()
    const data = g.getImageData(0, 0, MARK_BOX, MARK_BOX).data, out = []
    for (let y = MARK_STEP / 2; y < MARK_BOX; y += MARK_STEP) {
      for (let x = MARK_STEP / 2; x < MARK_BOX; x += MARK_STEP) {
        if (data[(Math.floor(y) * MARK_BOX + Math.floor(x)) * 4 + 3] > 140) out.push([x - MARK_BOX / 2, y - MARK_BOX / 2])
      }
    }
    return out
  }

  /**
   * @param dom - { scene, field, fx, halo, logo, copy, wordmark, glint, fly, edition, progress }
   * @param options - { mode: 'full'|'brief'|'still', seed: deals the lines (the same seed, the same scene) }
   */
  function createScene(dom, { mode, seed = 20261015 }) {
    const still = mode === 'still'
    let W = 0, H = 0, C = { x: 0, y: 0 }, dpr = 1
    let particles = [], rows = [], deck = [], shown = [], marks = null, palette = null, sheets = null, quality = 1

    function readPalette() {
      const style = getComputedStyle(document.documentElement)
      const read = name => style.getPropertyValue(name).trim()
      palette = { dark: document.documentElement.dataset.theme === 'dark', glyph: read('--glyph'), lit: read('--glyph-lit'), edge: read('--edge'), accent: read('--accent') }
      if (still) { sheets = null; return }
      const base = atlas(`rgb(${palette.glyph})`)
      const lit = atlas(palette.lit)
      sheets = { base, lit, near: softened(base), glow: softened(lit) }
    }

    /** 1 where a readable line may show, easing to 0 behind the mark and the name. */
    function clearance(x, y) {
      const dy = y - C.y
      return Math.max(clamp((Math.abs(x - C.x) - 230) / 70), clamp((-dy - 125) / 40), clamp((dy - 270) / 50))
    }

    /** Half the width of the column behind the mark and the name that a lane at height y passes behind. */
    function columnAt(y) {
      const dy = y - C.y
      return dy <= -165 || dy >= 320 ? 0 : dy < 95 ? 175 : 240
    }

    function layout() {
      W = innerWidth; H = innerHeight
      dpr = Math.min(devicePixelRatio || 1, 1.5)
      for (const canvas of [dom.field, dom.fx]) { canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr) }
      C = { x: W / 2, y: Math.max(150, H / 2 - 70) }
      dom.halo.style.left = `${C.x}px`; dom.halo.style.top = `${C.y}px`
      dom.logo.style.left = `${C.x}px`; dom.logo.style.top = `${C.y}px`
      dom.copy.style.top = `${C.y + 112}px`
      if (still) return
      marks ??= markPoints()
      // Everything below draws from one sequence, in a fixed order: the same seed and
      // window give the same scene, and the far texture comes last so a lighter scene
      // (lowerQuality) keeps everything else where it was.
      const rnd = random(seed)
      deck = shuffle([...QUOTES.keys()], rnd)
      const diagonal = Math.hypot(W, H)
      const zoom = clamp(Math.min(W / 1280, H / 820), 0.85, 1.3) // lines are set larger on a larger window
      const needed = marks.length + RING
      const nears = W * H > 900000 ? 2 : 1
      rows = []; particles = []; shown = []

      // Lanes for the readable lines that drift past the whole time, across the window. Above and
      // below the mark and the name they run from the start. In between they pass behind the mark
      // and the name, and are written in once the lines that were there have gone into the mark.
      const lanes = []
      for (let y = 64; y < H - 50; y += (70 + rnd() * 20) * zoom) {
        const at = y + (rnd() - 0.5) * 8, column = columnAt(at)
        lanes.push({ y: at, column, middle: column > 0, late: column > 0 })
      }

      // The deck is dealt front to back, so no line shows twice at once: first the readable lines
      // that come apart into the mark, then the outer lanes, then the near lines; the small far
      // lines go round what is left. Outer lanes with nothing left to show wait, and take the
      // lines that have gone into the mark.
      const inkOf = q => LINES[q].filter(g => !PAUSES.has(CHARS[g])).length
      let readable = 0
      for (let sum = 0; sum < needed * 0.5; readable++) sum += inkOf(deck[readable % deck.length])
      let open = Math.max(0, deck.length - readable - nears), early = 0, waiting = 0
      const outer = lanes.filter(lane => !lane.middle)
      for (const lane of outer) {
        if (!lane.late && open > 0) { lane.first = readable + early++; open -= 1 }
        else { lane.late = true; lane.first = waiting++ % readable }
      }
      // The outer lanes' lines are set now, so the lines below can keep clear of them. Lanes are set
      // large: they keep the wait company and should read at a glance.
      for (const lane of outer) {
        lane.size = (26 + rnd() * 8) * zoom
        lane.x0 = 16 + rnd() * Math.max(0, W - 32 - LINES[deck[lane.first]].length * lane.size * PITCH)
      }
      const nearFirst = readable + early, rest = Math.max(0, deck.length - nearFirst - nears)
      const spare = k => rest > 0 ? nearFirst + nears + k % rest : k % deck.length

      // Lines that come apart into the mark and its ring: a few large ones, smaller ones, then small
      // far ones. The readable ones keep clear of the lanes that show from the start; the small ones
      // may share a lane's row, clear of its line. None of them overlap.
      const fromStart = outer.filter(lane => !lane.late)
      const rowsOfLanes = fromStart.map(lane => ({ x: -Infinity, y: lane.y - lane.size * 0.85, w: Infinity, h: lane.size * 1.7 }))
      const linesOfLanes = fromStart.map(lane => ({ x: lane.x0 - 40, y: lane.y - lane.size * 0.65, w: LINES[deck[lane.first]].length * lane.size * PITCH + 80, h: lane.size * 1.3 }))
      const placed = []
      const clear = (box, boxes) => boxes.every(t => box.x > t.x + t.w || box.x + box.w < t.x || box.y > t.y + t.h || box.y + box.h < t.y)
      const ink = [], pauses = []
      const source = (q, size, alpha, born, small, glow = false) => {
        const w = LINES[q].length * size * PITCH, pad = small ? 14 : 28
        let box = null
        for (let attempt = 0; attempt < 40; attempt++) {
          const x = 20 + rnd() * Math.max(0, W - 40 - w), y = 44 + rnd() * Math.max(0, H - 88)
          box = { x: x - pad, y: y - size * 0.75, w: w + pad * 2, h: size * 1.5 }
          if (clear(box, placed) && clear(box, small ? linesOfLanes : rowsOfLanes)) break
        }
        placed.push(box)
        const x = box.x + pad, y = box.y + size * 0.75, j = rnd(), speed = (2 + rnd() * 5) / 1000
        // A line comes apart from its far end inward: the far lines first, so they all arrive together.
        const left = Math.hypot(x - C.x, y - C.y), right = Math.hypot(x + w - C.x, y - C.y)
        const outer = left > right ? 0 : LINES[q].length - 1
        const start = MOMENTS.converge + (1 - Math.max(left, right) / diagonal) * 380 + j * 100
        LINES[q].forEach((g, i) => {
          const p = { g, x0: x + (i + 0.5) * size * PITCH, y0: y, size, alpha, speed, glow, appear: born + i * TYPE_MS, j: rnd() }
          p.delay = start + Math.abs(i - outer) * 22 + p.j * 16
          p.dur = 780 + j * 220 + p.j * 60
          ;(PAUSES.has(CHARS[g]) ? pauses : ink).push(p)
        })
      }
      // The readable ones are dealt: the first large, the rest smaller.
      for (let k = 0; k < readable; k++) {
        const q = deck[k % deck.length]
        shown.push(QUOTES[q])
        if (ink.length < needed * 0.28) source(q, (24 + rnd() * 6) * zoom, 0.74 + rnd() * 0.14, rnd() * 200, false, true)
        else source(q, (15 + rnd() * 3) * zoom, 0.3 + rnd() * 0.12, rnd() * 320)
      }
      for (let k = 0; ink.length < needed; k++) source(deck[spare(k)], (10 + rnd() * 2.5) * zoom, 0.15 + rnd() * 0.09, rnd() * 400, true)
      // Each character goes to the part of the mark or the ring on its own side, so the
      // lines pour in instead of crossing. Spare characters and punctuation fade on the way.
      shuffle(ink, rnd)
      const angle = (x, y) => Math.atan2(y, x)
      const targets = [
        ...marks.map(([tx, ty]) => ({ kind: 'mark', tx, ty, at: angle(tx, ty) })),
        ...Array.from({ length: RING }, (_, slot) => {
          const a = -Math.PI / 2 + slot / RING * Math.PI * 2
          return { kind: 'ring', slot, at: angle(Math.cos(a), Math.sin(a)) }
        }),
      ].sort((a, b) => a.at - b.at)
      ink.slice(0, needed).sort((a, b) => angle(a.x0 - C.x, a.y0 - C.y) - angle(b.x0 - C.x, b.y0 - C.y))
        .forEach((p, k) => particles.push({ ...p, ...targets[k] }))
      for (const p of [...ink.slice(needed), ...pauses]) particles.push({ ...p, kind: 'fade' })

      // A row is a tape of lines (positions in the deck), one after another with a gap between,
      // scrolling left on a loop. The tape is at least as long as the row and its longest line, so
      // a line has gone before it comes round again. A row that passes behind the mark and the name
      // skips the column they take: what goes in on one side comes straight out on the other.
      // `x0` is where the first line is when the row is born.
      const row = (layer, { y, size, alpha, speed, born, space, slots = 1, pool, column = 0, hold = 0, keep = true, x0: fixed }) => {
        const span = W - 2 * column
        const x0 = (fixed ?? (layer === 'near' ? rnd() * W * 0.7 : 16 + rnd() * Math.max(0, span - 32 - LINES[deck[pool[0]]].length * size * PITCH))) + speed * born
        if (!keep) return
        for (let s = 0; s < slots; s++) {
          const lines = pool.map(at => (at + s * 11) % deck.length)
          const widths = lines.map(at => LINES[deck[at]].length * size * PITCH)
          const gap = Math.max(space, (span + Math.max(...widths) - widths.reduce((sum, w) => sum + w, 0)) / lines.length)
          const starts = [0]
          for (let k = 1; k < lines.length; k++) starts.push(starts[k - 1] + widths[k - 1] + gap)
          // Until `hold` the row shows its first line only: the next keeps off to the right, and the
          // one before it has gone off to the left.
          const late = hold > 0 && lines.length > 1 ? Math.max(0, span + speed * hold - x0 - starts[1]) : 0
          for (let k = 1; k < lines.length; k++) starts[k] += late
          const period = starts[lines.length - 1] + widths[lines.length - 1] + (hold > 0 ? Math.max(gap, x0) : gap)
          rows.push({ layer, y, size, alpha, speed, born, column, span, lines, widths, starts, period, typed: layer === 'mid', x0: x0 + s * period / lines.length / slots })
        }
      }
      // Each lane and near line goes round a share of the deck of its own, so no line shows twice
      // at once. The middle lanes open with lines not seen yet (rather than ones that have just
      // gone into the mark), short where they can be; then they take the short lines, which read
      // whole beside the mark, and every row takes turns at the rest.
      const starts = [...outer.map(lane => lane.first), ...Array.from({ length: nears }, (_, k) => nearFirst + k)].map(at => at % deck.length)
      const short = at => LINES[deck[at]].length <= SHORT
      const rank = at => (at >= nearFirst + nears ? 0 : 2) + (short(at) ? 0 : 1)
      const unused = [...deck.keys()].filter(at => !starts.includes(at)).sort((a, b) => rank(a) - rank(b))
      const middle = lanes.filter(lane => lane.middle)
      const pools = [...middle.map(() => []), ...starts.map(at => [at])]
      unused.slice(0, middle.length).forEach((at, k) => pools[k].push(at))
      const others = unused.slice(middle.length)
      others.filter(short).forEach((at, k) => pools[k % (middle.length || pools.length)].push(at))
      others.filter(at => !short(at)).forEach((at, k) => pools[k % pools.length].push(at))
      middle.forEach((lane, k) => { lane.pool = pools[k] })
      outer.forEach((lane, k) => { lane.pool = pools[middle.length + k] })
      for (const lane of middle) {
        lane.size = (24 + rnd() * 6) * zoom
        if (lane.pool.length === 0) continue
        // Its first line is written in whole on one side of the mark or the other, where it fits.
        const seam = C.x - lane.column, span = W - 2 * lane.column, w = LINES[deck[lane.pool[0]]].length * lane.size * PITCH
        const sides = [[16, seam - 16], [seam + 16, span - 16]].filter(([a, b]) => b - a >= w)
        const [a, b] = sides.length === 0 ? [seam - w / 2, seam + w / 2] : sides[Math.floor(rnd() * sides.length)]
        lane.x0 = a + rnd() * Math.max(0, b - a - w)
      }
      // The readable rows: bright, and quick enough to keep the wait moving.
      for (const lane of [...outer, ...middle.filter(lane => lane.pool.length > 0)]) {
        if (!lane.late) shown.push(QUOTES[deck[lane.pool[0]]])
        row('mid', {
          ...lane, alpha: lane.late ? 0.72 + rnd() * 0.14 : 0.8 + rnd() * 0.12, speed: (20 + rnd() * 14) / 1000,
          born: lane.late ? 2700 + rnd() * 900 : 80 + rnd() * 420, space: (lane.middle ? 110 + rnd() * 120 : 160 + rnd() * 200) * zoom, hold: lane.middle ? 0 : 3000,
        })
      }
      // One or two lines close to the eye: large, soft, faint and quicker.
      for (let k = 0; k < nears; k++) {
        const y = k === 0 ? C.y + 330 + rnd() * 70 : C.y - 210 - rnd() * 60
        row('near', { y, size: (84 + rnd() * 36) * zoom, alpha: 0.05 + rnd() * 0.02, speed: (40 + rnd() * 16) / 1000, born: 200 + rnd() * 400, space: W * (0.3 + rnd() * 0.4), pool: pools[middle.length + outer.length + k] })
      }
      // The far texture: small faint lines over everything but the lanes. It settles in while the
      // lines go into the mark, so the opening lines read on their own.
      const far = []
      for (let y = 30; y < H - 10; y += (26 + rnd() * 14) * zoom) {
        const first = spare(Math.floor(rnd() * 64))
        const options = { y, size: (9.5 + rnd() * 2.5) * zoom, alpha: 0.08 + rnd() * 0.07, speed: (6 + rnd() * 6) / 1000, born: 1000 + rnd() * 900, space: W * 0.8 + rnd() * 240, slots: 1 + Math.floor(rnd() * 2), pool: Array.from(deck, (_, i) => (first + i * 5) % deck.length) }
        if (lanes.every(lane => Math.abs(lane.y - y) > lane.size * 0.75)) far.push(options)
      }
      far.forEach((options, k) => row('far', { ...options, keep: quality >= 1 || k % 2 === 0 }))
    }

    /** Where a character of a line is before it leaves: drifting with its line, drawn gently toward the mark. */
    function home(p, tau) {
      const s = 1 - 0.05 * easeOut(clamp(tau / 2200))
      return [C.x + (p.x0 - p.speed * tau - C.x) * s, C.y + (p.y0 - C.y) * s]
    }

    function glyph(ctx, sheet, index, x, y, size) {
      const { cell, cols } = sheet
      ctx.drawImage(sheet.canvas, (index % cols) * cell, Math.floor(index / cols) * cell, cell, cell, x - size / 2, y - size / 2, size, size)
    }

    // How each depth moves and settles: z scales the shockwave and the reveal, calm is how far it
    // dims once the mark is in, floor is how much of it shows behind the mark and the name.
    const LAYERS = {
      far: { z: 0.55, calm: 0.55, floor: 0.4, fadeIn: 900 },
      mid: { z: 1, calm: 0.95, floor: 0, fadeIn: 1400 },
      near: { z: 1.8, calm: 0.7, floor: 0.3, fadeIn: 1100 },
    }

    /** One row of lines: the shockwave nudges it, the reveal blows it away. */
    function drawRow(ctx, r, tau, shock, scatter) {
      const layer = LAYERS[r.layer]
      if (tau < r.born) return
      let alpha = r.alpha * lerp(1, layer.calm, ease(clamp((tau - 1400) / 1400)))
      if (!r.typed) alpha *= clamp((tau - r.born) / layer.fadeIn)
      alpha *= 1 - scatter
      if (alpha < 0.005) return
      const sheet = r.layer === 'near' ? sheets.near : sheets.base
      const push = shock * 16 / layer.z + scatter * 420 * layer.z
      const pitch = r.size * PITCH, offset = r.x0 - r.speed * tau
      for (let k = 0; k < r.lines.length; k++) {
        const w = r.widths[k], x = ((offset + r.starts[k] + w) % r.period + r.period) % r.period - w
        if (x >= r.span) continue
        drawLine(ctx, r, LINES[deck[r.lines[k]]], x, pitch, alpha, sheet, push, tau)
      }
    }

    /** One line of a row, starting at x along it. */
    function drawLine(ctx, r, line, x, pitch, alpha, sheet, push, tau) {
      const layer = LAYERS[r.layer]
      for (let i = 0; i < line.length; i++) {
        let gx = x + (i + 0.5) * pitch, gy = r.y
        if (r.column > 0 && gx >= C.x - r.column) gx += 2 * r.column
        let a = alpha * (r.column > 0 ? clamp((Math.abs(gx - C.x) - r.column) / FADE) : lerp(layer.floor, 1, clearance(gx, gy)))
        const at = tau - r.born - i * TYPE_MS
        if (r.typed) a *= clamp(at / 140)
        if (a < 0.01) continue
        if (push > 0) { const d = Math.atan2(gy - C.y, gx - C.x); gx += Math.cos(d) * push; gy += Math.sin(d) * push }
        if (gx < -r.size || gx > W + r.size) continue
        if (r.layer === 'mid') { ctx.globalAlpha = a * (palette.dark ? 0.5 : 0.16); glyph(ctx, sheets.glow, line[i], gx, gy, r.size * 1.25) }
        ctx.globalAlpha = a
        glyph(ctx, sheet, line[i], gx, gy, r.size)
        if (r.typed && at < FRESH_MS) { ctx.globalAlpha = Math.min(1, a * 1.4) * (1 - at / FRESH_MS); glyph(ctx, sheets.lit, line[i], gx, gy, r.size) }
      }
    }

    /** Lines, characters, trails, the flare and the shockwave. */
    function drawField(ctx, s) {
      const { tau, outro, progress } = s
      const lock = ease(clamp((tau - MOMENTS.lock) / MOMENTS.lockMs))
      const markScale = lerp(1, LOGO / MARK_BOX, lock)
      const ringR = lerp(176, LOGO / 2 + 36, lock) + Math.sin(tau / 900) * 1.5
      const orbit = tau * 0.00007
      const lit = Math.round(progress * RING)
      const scatter = easeIn(clamp((outro - 0.15) / 0.7))
      const shock = Math.sin(clamp((tau - MOMENTS.lock - 250) / 700) * Math.PI)
      const trails = quality >= 1
      ctx.globalCompositeOperation = palette.dark ? 'lighter' : 'source-over'
      for (const r of rows) if (r.layer !== 'near') drawRow(ctx, r, tau, shock, scatter)
      for (const p of particles) {
        const appear = clamp((tau - p.appear) / 140)
        if (appear <= 0) continue
        let [x, y] = home(p, tau)
        if (p.kind !== 'mark' && shock > 0) {
          const a = Math.atan2(y - C.y, x - C.x), push = shock * 16
          x += Math.cos(a) * push; y += Math.sin(a) * push
        }
        let size = p.size, alpha = p.alpha * appear, sheet = sheets.base
        const u = ease(clamp((tau - p.delay) / p.dur))
        let tx, ty, ts, ta
        if (p.kind === 'mark') {
          tx = C.x + p.tx * markScale; ty = C.y + p.ty * markScale; ts = 8.5 * markScale + 0.5; ta = 0.95 * (1 - lock)
        } else if (p.kind === 'ring') {
          const a = -Math.PI / 2 + p.slot / RING * Math.PI * 2 + orbit
          tx = C.x + Math.cos(a) * ringR; ty = C.y + Math.sin(a) * ringR; ts = 10.5
          const on = p.slot < lit
          ta = on ? 0.95 : 0.26
          if (on && u >= 1) sheet = sheets.lit
        } else {
          // Punctuation and spare characters are drawn in and fade on the way.
          tx = lerp(x, C.x, 0.55); ty = lerp(y, C.y, 0.55); ts = size * 0.5; ta = 0
        }
        // A short trail while a character streams in.
        if (trails && p.kind !== 'fade' && u > 0 && u < 1) {
          const back = ease(clamp((tau - 34 - p.delay) / p.dur)), [px, py] = home(p, tau - 34)
          const bx = lerp(px, tx, back), by = lerp(py, ty, back), nx = lerp(x, tx, u), ny = lerp(y, ty, u)
          if (Math.hypot(nx - bx, ny - by) > 3) {
            ctx.globalAlpha = 0.32 * lerp(alpha, ta, u); ctx.strokeStyle = palette.lit; ctx.lineWidth = 1.1
            ctx.beginPath(); ctx.moveTo(bx - (nx - bx) * 2.2, by - (ny - by) * 2.2); ctx.lineTo(nx, ny); ctx.stroke()
          }
        }
        x = lerp(x, tx, u); y = lerp(y, ty, u); size = lerp(size, ts, u); alpha = lerp(alpha, ta, u)
        if (p.kind === 'ring' && scatter > 0) {
          const a = Math.atan2(y - C.y, x - C.x)
          x += Math.cos(a) * scatter * 760; y += Math.sin(a) * scatter * 760; alpha *= 1 - scatter
        }
        if (alpha < 0.01) continue
        if (p.glow && u < 1) { ctx.globalAlpha = alpha * (1 - u) * (palette.dark ? 0.5 : 0.16); glyph(ctx, sheets.glow, p.g, x, y, size * 1.25) }
        ctx.globalAlpha = alpha
        glyph(ctx, sheet, p.g, x, y, size)
        // The newest characters of a line catch the light, like fresh ink.
        const at = tau - p.appear
        if (u === 0 && at < FRESH_MS) { ctx.globalAlpha = Math.min(1, alpha * 1.4) * (1 - at / FRESH_MS); glyph(ctx, sheets.lit, p.g, x, y, size) }
      }
      for (const r of rows) if (r.layer === 'near') drawRow(ctx, r, tau, shock, scatter)
      // The moment the mark settles: a flare and a shockwave.
      const flare = Math.sin(clamp((tau - MOMENTS.lock - 150) / 420) * Math.PI)
      if (flare > 0) {
        const g = ctx.createRadialGradient(C.x, C.y, 0, C.x, C.y, 150)
        g.addColorStop(0, palette.dark ? `rgba(200,225,255,${0.42 * flare})` : `rgba(${palette.edge},${0.22 * flare})`)
        g.addColorStop(1, 'rgba(0,0,0,0)')
        ctx.globalAlpha = 1; ctx.fillStyle = g; ctx.beginPath(); ctx.arc(C.x, C.y, 150, 0, Math.PI * 2); ctx.fill()
      }
      const wave = clamp((tau - MOMENTS.lock - 250) / 900)
      if (wave > 0 && wave < 1) {
        ctx.globalAlpha = (1 - wave) * 0.5; ctx.strokeStyle = palette.lit; ctx.lineWidth = 1.5 * (1 - wave) + 0.5
        ctx.beginPath(); ctx.arc(C.x, C.y, LOGO / 2 + 30 + easeOut(wave) * 520, 0, Math.PI * 2); ctx.stroke()
      }
      ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over'
    }

    /** Still scenes keep the ring as a plain arc of the same progress. */
    function drawStillRing(ctx, progress) {
      const r = LOGO / 2 + 36
      ctx.lineWidth = 2; ctx.lineCap = 'round'
      ctx.strokeStyle = `rgba(${palette.glyph},0.22)`
      ctx.beginPath(); ctx.arc(C.x, C.y, r, 0, Math.PI * 2); ctx.stroke()
      if (progress > 0) {
        ctx.strokeStyle = palette.accent
        ctx.beginPath(); ctx.arc(C.x, C.y, r, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * progress); ctx.stroke()
      }
    }

    /**
     * Draw one frame.
     * @param s - { tau, outro, progress, target, enter, done }
     */
    function draw(s) {
      const ctx = dom.field.getContext('2d'), top = dom.fx.getContext('2d')
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H)
      top.setTransform(dpr, 0, 0, dpr, 0, 0); top.clearRect(0, 0, W, H)
      const { tau, outro, target } = s
      const shownProgress = lerp(s.progress, 1, clamp(outro / 0.18))
      dom.scene.style.opacity = String(s.enter * (still ? 1 - outro : 1))
      dom.progress.setAttribute('aria-valuenow', String(Math.round(shownProgress * 100)))

      if (still) {
        drawStillRing(ctx, shownProgress)
        dom.logo.style.opacity = '1'; dom.logo.style.transform = 'none'
        dom.halo.style.opacity = '0.8'
        dom.wordmark.style.clipPath = 'none'
        dom.glint.style.opacity = '0'
        dom.copy.style.opacity = '1'; dom.copy.style.transform = 'none'
        dom.fly.style.visibility = 'hidden'
        return
      }

      drawField(ctx, { tau, outro, progress: shownProgress })
      const lock = ease(clamp((tau - MOMENTS.lock) / MOMENTS.lockMs))
      const breath = 1 + Math.sin(tau / 700) * 0.012 * lock
      const pulse = outro > 0 ? 1 + Math.sin(clamp(outro / 0.18) * Math.PI) * 0.06 : 1
      dom.logo.style.opacity = String(outro > 0.2 ? 0 : lock)
      dom.logo.style.transform = `scale(${lerp(1.08, 1, lock) * breath * pulse})`
      dom.halo.style.opacity = String((0.35 + 0.45 * lock + Math.sin(tau / 700) * 0.08 * lock) * (1 - outro))

      // The name writes itself in, with a glint riding the pen edge.
      const word = ease(clamp((tau - MOMENTS.word) / MOMENTS.wordMs))
      const leave = ease(clamp(outro / 0.35))
      dom.wordmark.style.clipPath = `inset(-20% ${(1 - word) * 100}% -20% 0)`
      dom.copy.style.opacity = String(clamp((tau - (MOMENTS.word - 50)) / 200) * (1 - leave))
      dom.copy.style.transform = `translateY(${-10 * leave}px)`
      const box = dom.wordmark.getBoundingClientRect(), copyBox = dom.copy.getBoundingClientRect()
      dom.glint.style.left = `${box.left - copyBox.left + box.width * word}px`
      dom.glint.style.top = `${box.top - copyBox.top + box.height * 0.62}px`
      dom.glint.style.opacity = String(word > 0 && word < 1 ? Math.sin(word * Math.PI) : 0)
      dom.edition.style.opacity = String(0.6 * (1 - outro))

      // The reveal: the surface underneath opens from the mark outward.
      const reveal = ease(clamp((outro - 0.12) / 0.78))
      const maxR = Math.hypot(Math.max(C.x, W - C.x), Math.max(C.y, H - C.y)) + 40
      const r = reveal * maxR
      dom.scene.style.maskImage = outro > 0.12 ? `radial-gradient(circle at ${C.x}px ${C.y}px, transparent ${r}px, #000 ${r + 1.5}px)` : 'none'
      if (outro > 0.12 && outro < 1) {
        const a = Math.sin(clamp((outro - 0.12) / 0.88) * Math.PI)
        const g = top.createRadialGradient(C.x, C.y, Math.max(0, r - 26), C.x, C.y, r + 6)
        g.addColorStop(0, `rgba(${palette.edge},0)`); g.addColorStop(0.8, `rgba(${palette.edge},${0.55 * a})`); g.addColorStop(1, `rgba(${palette.edge},0)`)
        top.fillStyle = g; top.beginPath(); top.arc(C.x, C.y, r + 6, 0, Math.PI * 2); top.fill()
      }

      // The mark flies to its place on the surface (or, without one, settles away where it is).
      const fly = dom.fly, f = ease(clamp((outro - 0.2) / 0.7))
      fly.style.visibility = outro > 0.2 && !s.done ? 'visible' : 'hidden'
      if (target !== null && target !== undefined) {
        const size = lerp(LOGO, target.width, f)
        const x = lerp(C.x, target.x + target.width / 2, f) - size / 2, y = lerp(C.y, target.y + target.height / 2, f) - size / 2
        fly.style.transform = `translate(${x}px, ${y}px) scale(${size / LOGO})`
        fly.style.opacity = String(1 - clamp((f - 0.8) / 0.2))
      } else {
        const size = lerp(LOGO, LOGO * 0.7, f)
        fly.style.transform = `translate(${C.x - size / 2}px, ${C.y - size / 2}px) scale(${size / LOGO})`
        fly.style.opacity = String(1 - clamp(f / 0.6))
      }
    }

    /** Half the far texture and no trails on a machine that cannot keep up. */
    function lowerQuality() {
      if (quality < 1) return false
      quality = 0.5
      layout()
      return true
    }

    function retheme() { readPalette() }

    readPalette()
    layout()
    return { draw, layout, retheme, lowerQuality, center: () => ({ ...C }), quotes: () => [...shown] }
  }

  root.OpeningScene = Object.freeze({ createScene, QUOTES, LOGO })
})(globalThis)
