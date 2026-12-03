/**
 * Resumable, verified package download into update\downloads.
 *
 * The file is written as `<sha256>.part` and only becomes `<sha256>.zip`
 * after its size and sha256 match the version info, so anything named .zip
 * in that folder has been verified at least once.
 *
 * fetch is injected. In Electron it must be `createRequestFetch({ request: net.request })`
 * (system proxy applies as with net.fetch), not net.fetch itself: Electron 33's
 * net.fetch follows redirects but returns a Response whose `url` is always '',
 * so where a redirect ended up cannot be checked, and `redirect: 'manual'`
 * rejects instead of returning the 3xx. A response without a final `url` is
 * therefore refused (INSECURE_URL).
 */
import nodeFs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

const SHA256 = /^[0-9a-f]{64}$/
const PROGRESS_INTERVAL_MS = 500 // ≤ 2 updates per second, plus the final one
const HASH_BLOCK = 1 << 20
const RENAME_RETRY_MS = [50, 150, 400]

const MESSAGES = {
  INVALID_ARGUMENT: '更新包的下载参数不正确',
  INSECURE_URL: '更新包的下载地址不安全，只接受 https',
  LINK_DEAD: '更新包的下载地址已失效',
  HTTP_ERROR: '下载服务器返回了错误',
  SIZE_MISMATCH: '下载到的更新包大小和版本信息不一致',
  HASH_MISMATCH: '下载到的更新包校验不通过',
  ABORTED: '下载已取消',
  NETWORK: '网络中断，更新包没有下载完',
  IO: '更新包写入磁盘失败',
}

// Errors this module made itself, so a wrapper never re-labels them.
const own = new WeakSet()

function downloadError(code, { status, cause, retryable } = {}) {
  const message = status ? `${MESSAGES[code]}（HTTP ${status}）` : MESSAGES[code]
  const error = cause === undefined ? new Error(message) : new Error(message, { cause })
  error.code = code
  // Advice for the caller's backoff loop: connection trouble and server
  // overload come back on their own; a wrong file or a dead link do not.
  error.retryable = retryable ?? code === 'NETWORK'
  if (status) error.status = status
  own.add(error)
  return error
}

/**
 * Only https, plus plain http to 127.0.0.1 when explicitly allowed for tests
 * (WRITERX_UPDATE_ALLOW_LOOPBACK_HTTP=1, read by the caller).
 * @param {string} url
 * @param {{ allowLoopbackHttp?: boolean }} [options]
 * @returns {boolean}
 */
export function isAllowedDownloadUrl(url, { allowLoopbackHttp = false } = {}) {
  let parsed
  try { parsed = new URL(String(url)) } catch { return false }
  if (parsed.protocol === 'https:') return true
  return allowLoopbackHttp === true && parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1'
}

/** Redirect hops a package link may take (Gitee release links take one or two). */
export const MAX_REDIRECTS = 5
/** No response (headers) this long after a request or a redirect hop went out: the link host is not answering. */
export const HEADERS_TIMEOUT_MS = 30_000
/** No bytes this long while the reader waits for them: the transfer has stalled. */
export const IDLE_TIMEOUT_MS = 60_000

/**
 * @typedef {{
 *   status: number, statusText: string, ok: boolean, url: string, redirected: boolean,
 *   headers: Headers, body: ReadableStream<Uint8Array>,
 * }} RequestFetchResponse
 */

/**
 * A fetch for {@link downloadVerified} built on Electron's `net.request`
 * (ClientRequest), so every redirect hop is checked before it is followed:
 * `redirect: 'manual'` plus `followRedirect()` inside the 'redirect' event,
 * only for https targets (http://127.0.0.1 when `allowLoopbackHttp`), at most
 * `maxRedirects` hops. The response reports the final `url`. net.request goes
 * through the session's proxy settings like net.fetch does.
 *
 * Errors: a refused hop rejects with code INSECURE_URL, too many hops with
 * HTTP_ERROR (not retryable), an aborted signal with ABORTED; connection
 * errors are passed through for downloadVerified to label NETWORK. The body
 * stream errors the same way when the transfer breaks.
 *
 * A connection that stays open but goes quiet is a retryable NETWORK error, so the
 * caller's resume and retry take over instead of a download that waits forever: no
 * response within `headersTimeoutMs` of a request or hop, or no bytes for
 * `idleTimeoutMs` while the reader waits for them (a slow reader holding the
 * network back does not count).
 *
 * @param {{ request: (options: object) => any, allowLoopbackHttp?: boolean, maxRedirects?: number, headersTimeoutMs?: number, idleTimeoutMs?: number }} options
 *   request: Electron's `net.request`, injected by main (this module must not import electron).
 * @returns {(url: string, init?: { method?: string, headers?: HeadersInit, signal?: AbortSignal, cache?: string }) => Promise<RequestFetchResponse>}
 */
export function createRequestFetch({
  request, allowLoopbackHttp = false, maxRedirects = MAX_REDIRECTS, headersTimeoutMs = HEADERS_TIMEOUT_MS, idleTimeoutMs = IDLE_TIMEOUT_MS,
} = {}) {
  if (typeof request !== 'function') throw new TypeError('createRequestFetch: request (Electron net.request) is required')
  return (url, init = {}) => new Promise((resolve, reject) => {
    const signal = init?.signal
    let currentUrl = String(url)
    let redirects = 0
    let settled = false
    let req = null
    // Once the response is handed out, later failures go to its body stream instead.
    let bodyFail = null
    let headersTimer = null
    const onAbort = () => abortWith(downloadError('ABORTED'))
    const cleanup = () => signal?.removeEventListener?.('abort', onAbort)
    const stopHeadersTimer = () => {
      clearTimeout(headersTimer)
      headersTimer = null
    }
    const waitForHeaders = () => {
      stopHeadersTimer()
      headersTimer = setTimeout(() => abortWith(downloadError('NETWORK', { cause: new Error(`no response within ${headersTimeoutMs} ms`) })), headersTimeoutMs)
      headersTimer.unref?.()
    }
    const fail = error => {
      stopHeadersTimer()
      if (!settled) {
        settled = true
        cleanup()
        reject(error)
        return
      }
      bodyFail?.(error)
    }
    // fail first, then abort: the 'abort' / 'error' events abort() fires must not replace the reason.
    const abortWith = error => {
      fail(error)
      try { req?.abort() } catch { /* already finished */ }
    }

    if (signal?.aborted) {
      reject(downloadError('ABORTED'))
      return
    }
    if (!isAllowedDownloadUrl(currentUrl, { allowLoopbackHttp })) {
      reject(downloadError('INSECURE_URL'))
      return
    }
    try {
      const options = { method: init?.method ?? 'GET', url: currentUrl, redirect: 'manual' }
      if (typeof init?.cache === 'string') options.cache = init.cache
      req = request(options)
      new Headers(init?.headers ?? {}).forEach((value, name) => req.setHeader(name, value))
    } catch (error) {
      settled = true
      reject(error)
      return
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })

    req.on('redirect', (statusCode, method, redirectUrl) => {
      if (settled) return
      redirects += 1
      let next
      try { next = new URL(String(redirectUrl), currentUrl).href } catch { next = '' }
      if (redirects > maxRedirects) {
        abortWith(downloadError('HTTP_ERROR', { status: statusCode, retryable: false }))
        return
      }
      if (!isAllowedDownloadUrl(next, { allowLoopbackHttp })) {
        abortWith(downloadError('INSECURE_URL'))
        return
      }
      currentUrl = next
      try {
        req.followRedirect()
        waitForHeaders()
      } catch (error) {
        abortWith(error)
      }
    })
    req.on('response', message => {
      stopHeadersTimer()
      if (settled) {
        try { message.destroy?.() } catch { /* nothing to free */ }
        return
      }
      settled = true
      const headers = new Headers()
      for (const [name, value] of Object.entries(message.headers ?? {})) {
        for (const item of Array.isArray(value) ? value : [value]) {
          try { headers.append(name, String(item)) } catch { /* a header fetch cannot represent */ }
        }
      }
      let finished = false
      // Runs only while the reader waits for bytes; a paused (slow) reader stops it.
      let idleTimer = null
      const quiet = () => {
        clearTimeout(idleTimer)
        idleTimer = null
      }
      const waitForBytes = () => {
        quiet()
        idleTimer = setTimeout(() => {
          bodyFail?.(downloadError('NETWORK', { cause: new Error(`no data for ${idleTimeoutMs} ms`) }))
          try { req.abort() } catch { /* already finished */ }
        }, idleTimeoutMs)
        idleTimer.unref?.()
      }
      const body = new ReadableStream({
        start(controller) {
          bodyFail = error => {
            if (finished) return
            finished = true
            quiet()
            cleanup()
            controller.error(error)
          }
          message.on('data', chunk => {
            if (finished) return
            controller.enqueue(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk))
            // Backpressure: hold the network until the reader asks for more.
            if ((controller.desiredSize ?? 1) <= 0) {
              message.pause?.()
              quiet()
            } else {
              waitForBytes()
            }
          })
          message.on('end', () => {
            if (finished) return
            finished = true
            quiet()
            cleanup()
            controller.close()
          })
          message.on('error', error => bodyFail(error))
          message.on('aborted', () => bodyFail(new Error('response aborted')))
        },
        pull() {
          message.resume?.()
          waitForBytes()
        },
        cancel() {
          finished = true
          quiet()
          cleanup()
          try { req.abort() } catch { /* already finished */ }
        },
      })
      const status = message.statusCode
      resolve({
        status,
        statusText: message.statusMessage ?? '',
        ok: status >= 200 && status < 300,
        url: currentUrl,
        redirected: redirects > 0,
        headers,
        body,
      })
    })
    req.on('error', error => fail(error))
    req.on('abort', () => fail(new Error('request aborted')))
    try {
      req.end()
      waitForHeaders()
    } catch (error) {
      abortWith(error)
    }
  })
}

/**
 * Where a package with this hash lives while downloading and once verified.
 * @param {string} dir
 * @param {string} sha256
 * @returns {{ part: string, zip: string }}
 */
export function downloadPaths(dir, sha256) {
  const hash = String(sha256).toLowerCase()
  return { part: path.join(dir, `${hash}.part`), zip: path.join(dir, `${hash}.zip`) }
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw downloadError('ABORTED')
}

function transferError(error, signal) {
  if (own.has(error)) return error
  return signal?.aborted ? downloadError('ABORTED', { cause: error }) : downloadError('NETWORK', { cause: error })
}

function cancelBody(response) {
  try { response?.body?.cancel?.().catch(() => {}) } catch { /* locked or already closed */ }
}

async function remove(fs, file) {
  try { await fs.promises.rm(file, { force: true }) } catch { /* next run overwrites it */ }
}

async function fileSize(fs, file) {
  try {
    const stat = await fs.promises.stat(file)
    return stat.isFile() ? stat.size : -1
  } catch (error) {
    if (error?.code === 'ENOENT') return -1
    throw downloadError('IO', { cause: error })
  }
}

/** Feed the first `length` bytes of `file` into `hash`; false if the file is shorter. */
async function hashInto(fs, file, length, hash, signal) {
  let handle
  try {
    handle = await fs.promises.open(file, 'r')
    const buffer = Buffer.allocUnsafe(Math.min(HASH_BLOCK, Math.max(1, length)))
    let position = 0
    while (position < length) {
      throwIfAborted(signal)
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, length - position), position)
      if (bytesRead === 0) return false
      hash.update(buffer.subarray(0, bytesRead))
      position += bytesRead
    }
    return true
  } catch (error) {
    if (own.has(error)) throw error
    throw downloadError('IO', { cause: error })
  } finally {
    await handle?.close().catch(() => {})
  }
}

/** A complete file whose size and hash match; a wrong one is deleted. */
async function verifiedFile(fs, file, size, sha256, signal) {
  const actual = await fileSize(fs, file)
  if (actual < 0) return false
  if (actual === size) {
    const hash = createHash('sha256')
    if (await hashInto(fs, file, size, hash, signal) && hash.digest('hex') === sha256) return true
  }
  await remove(fs, file)
  return false
}

async function renameWithRetry(fs, from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.promises.rename(from, to)
      return
    } catch (error) {
      // Antivirus scanners briefly lock a freshly closed 300 MB zip on Windows.
      const transient = error?.code === 'EPERM' || error?.code === 'EACCES' || error?.code === 'EBUSY'
      if (!transient || attempt >= RENAME_RETRY_MS.length) throw downloadError('IO', { cause: error })
      await new Promise(resolve => setTimeout(resolve, RENAME_RETRY_MS[attempt]))
    }
  }
}

function createProgress(onProgress, total, now) {
  let last = -Infinity
  const emit = received => {
    try {
      const result = onProgress({ received, total })
      if (result && typeof result.catch === 'function') result.catch(() => {})
    } catch { /* the UI must not break the download */ }
  }
  return {
    update(received) {
      if (typeof onProgress !== 'function') return
      const time = now()
      if (time - last < PROGRESS_INTERVAL_MS) return
      last = time
      emit(received)
    },
    final(received) {
      if (typeof onProgress === 'function') emit(received)
    },
  }
}

function parseContentRange(value) {
  const match = /^\s*bytes\s+(\d+)-(\d+)\/(\d+|\*)\s*$/i.exec(value ?? '')
  if (!match) return null
  return { start: Number(match[1]), end: Number(match[2]), total: match[3] === '*' ? null : Number(match[3]) }
}

function declaredLength(response) {
  // With a content-encoding the length is of the encoded bytes, not the file.
  const encoding = (response.headers.get('content-encoding') ?? '').trim().toLowerCase()
  if (encoding && encoding !== 'identity') return null
  const value = response.headers.get('content-length')
  return value !== null && /^\d+$/.test(value.trim()) ? Number(value) : null
}

/**
 * Download one package to `<dir>/<sha256>.zip`, resuming `<sha256>.part`.
 *
 * - A `.zip` already there that verifies is returned without any request.
 * - With a `.part`, sends `Range: bytes=N-`; a 206 whose Content-Range starts
 *   at N continues it (the kept prefix is re-hashed), a 200 restarts from 0,
 *   a 416 or a mismatched Content-Range deletes the part and asks again.
 * - Stops as soon as more than `size` bytes arrive.
 * - Errors carry `code` (LINK_DEAD, HTTP_ERROR, SIZE_MISMATCH, HASH_MISMATCH,
 *   ABORTED, NETWORK, IO, INSECURE_URL, INVALID_ARGUMENT) and `retryable`.
 *   SIZE_MISMATCH and HASH_MISMATCH delete the part; the others keep it so
 *   the next attempt resumes.
 * - `fetch` must report where it ended up in `response.url` (Node's fetch and
 *   {@link createRequestFetch} do; Electron's net.fetch does not): a response
 *   without one, or one that ended up off https, is INSECURE_URL.
 *
 * @param {{
 *   url: string, size: number, sha256: string, dir: string,
 *   fetch: typeof globalThis.fetch, fs?: typeof import('node:fs'), signal?: AbortSignal,
 *   onProgress?: (progress: { received: number, total: number }) => void,
 *   allowLoopbackHttp?: boolean, now?: () => number,
 * }} options
 * @returns {Promise<{ path: string, reused: boolean, resumedFrom: number, downloaded: number }>}
 */
export async function downloadVerified({ url, size, sha256, dir, fetch, fs = nodeFs, signal, onProgress, allowLoopbackHttp = false, now = Date.now } = {}) {
  const expected = typeof sha256 === 'string' ? sha256.toLowerCase() : ''
  if (typeof fetch !== 'function' || !SHA256.test(expected) || !Number.isSafeInteger(size) || size < 0 || typeof dir !== 'string' || dir === '') {
    throw downloadError('INVALID_ARGUMENT')
  }
  if (!isAllowedDownloadUrl(url, { allowLoopbackHttp })) throw downloadError('INSECURE_URL')
  throwIfAborted(signal)

  const { part, zip } = downloadPaths(dir, expected)
  const progress = createProgress(onProgress, size, now)
  try {
    await fs.promises.mkdir(dir, { recursive: true })
  } catch (error) {
    throw downloadError('IO', { cause: error })
  }

  if (await verifiedFile(fs, zip, size, expected, signal)) {
    progress.final(size)
    return { path: zip, reused: true, resumedFrom: 0, downloaded: 0 }
  }

  let offset = await fileSize(fs, part)
  if (offset >= size) {
    // A complete part from a run that died before the rename.
    if (offset === size && await verifiedFile(fs, part, size, expected, signal)) {
      await renameWithRetry(fs, part, zip)
      progress.final(size)
      return { path: zip, reused: true, resumedFrom: size, downloaded: 0 }
    }
    await remove(fs, part)
    offset = 0
  }
  offset = Math.max(0, offset)

  let restarted = false
  for (;;) {
    let response
    try {
      response = await fetch(url, {
        method: 'GET',
        headers: offset > 0 ? { range: `bytes=${offset}-` } : {},
        redirect: 'follow',
        cache: 'no-store', // keep 300 MB packages out of Chromium's HTTP cache
        signal,
      })
    } catch (error) {
      throw transferError(error, signal)
    }

    // Redirects were followed for us; the place we ended up must obey the same rule.
    // No url means the fetch cannot say where it ended up (Electron's net.fetch): refuse rather than guess.
    if (typeof response?.url !== 'string' || !isAllowedDownloadUrl(response.url, { allowLoopbackHttp })) {
      cancelBody(response)
      throw downloadError('INSECURE_URL')
    }

    const status = response.status
    if (status === 404 || status === 403 || status === 410) {
      cancelBody(response)
      throw downloadError('LINK_DEAD', { status })
    }

    if (status === 206) {
      const range = parseContentRange(response.headers.get('content-range'))
      if (!range || range.start !== offset) {
        cancelBody(response)
        if (offset > 0 && !restarted) {
          await remove(fs, part)
          offset = 0
          restarted = true
          continue
        }
        throw downloadError('HTTP_ERROR', { status })
      }
      if (range.total !== null && range.total !== size) {
        cancelBody(response)
        await remove(fs, part)
        throw downloadError('SIZE_MISMATCH')
      }
      return await receive(response, offset)
    }

    if (status === 200) return await receive(response, 0)

    cancelBody(response)
    if (status === 416 && offset > 0 && !restarted) {
      // The server says our part is past its end: that part is not this file.
      await remove(fs, part)
      offset = 0
      restarted = true
      continue
    }
    throw downloadError('HTTP_ERROR', { status, retryable: status >= 500 || status === 408 || status === 429 })
  }

  async function receive(response, start) {
    const declared = declaredLength(response)
    if (declared !== null && (declared > size - start || (response.status === 200 && declared !== size))) {
      cancelBody(response)
      await remove(fs, part)
      throw downloadError('SIZE_MISMATCH')
    }

    const hash = createHash('sha256')
    if (start > 0) {
      let intact
      try {
        intact = await hashInto(fs, part, start, hash, signal)
      } catch (error) {
        cancelBody(response)
        throw error
      }
      if (!intact) {
        cancelBody(response)
        throw downloadError('IO')
      }
    }

    let handle
    try {
      handle = await fs.promises.open(part, start > 0 ? 'r+' : 'w')
      if (start > 0) await handle.truncate(start)
    } catch (error) {
      cancelBody(response)
      await handle?.close().catch(() => {})
      throw downloadError('IO', { cause: error })
    }

    let received = start
    let failure = null
    const reader = response.body ? response.body.getReader() : null
    try {
      progress.update(received)
      while (reader) {
        let chunk
        try {
          chunk = await reader.read()
        } catch (error) {
          throw transferError(error, signal)
        }
        if (chunk.done) break
        const bytes = chunk.value
        if (!bytes?.length) continue
        if (received + bytes.length > size) throw downloadError('SIZE_MISMATCH')
        try {
          await handle.write(bytes, 0, bytes.length, received)
        } catch (error) {
          throw downloadError('IO', { cause: error })
        }
        hash.update(bytes)
        received += bytes.length
        progress.update(received)
      }
    } catch (error) {
      failure = error
    } finally {
      if (failure) reader?.cancel().catch(() => {})
      await handle.close().catch(() => {})
    }

    if (failure) {
      if (failure.code === 'SIZE_MISMATCH') await remove(fs, part)
      throw failure
    }
    if (received < size) {
      // Clean end of stream but short: the connection was cut. Keep the part.
      throw signal?.aborted ? downloadError('ABORTED') : downloadError('NETWORK')
    }
    if (hash.digest('hex') !== expected) {
      await remove(fs, part)
      throw downloadError('HASH_MISMATCH')
    }
    await renameWithRetry(fs, part, zip)
    progress.final(received)
    return { path: zip, reused: false, resumedFrom: start, downloaded: received - start }
  }
}
