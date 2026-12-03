import { StringDecoder } from 'node:string_decoder'

/** Keep the official launch credential in memory, never in persisted diagnostics. */
export function redactEngineOutput(line) {
  return line.replace(/([?&]token=)[^\s&#)]+/giu, '$1[redacted]')
}

/** Accept only the child engine's canonical loopback startup announcement. */
export function engineLaunchUrl(line, port) {
  const match = /^dsh web: (http:\/\/[^\s)]+)/u.exec(line.trim())
  if (!match) return undefined
  try {
    const url = new URL(match[1])
    if (url.origin !== `http://127.0.0.1:${port}` || url.pathname !== '/'
      || url.username || url.password || url.hash
      || [...url.searchParams.keys()].length !== 1) return undefined
    const token = url.searchParams.get('token')
    if (!token || !/^[A-Za-z0-9_-]+$/u.test(token)) return undefined
    return url.href
  } catch {
    return undefined
  }
}

/** Decode whole UTF-8 lines before inspection/redaction, even across pipe chunks. */
export function createEngineOutputReader({ port, onReadyUrl, onLine }) {
  const decoder = new StringDecoder('utf8')
  let pending = ''
  let discarding = false
  const emit = line => {
    const url = engineLaunchUrl(line, port)
    if (url) onReadyUrl?.(url)
    onLine(redactEngineOutput(line))
  }
  const consume = text => {
    pending += text
    let newline
    while ((newline = pending.indexOf('\n')) !== -1) {
      const line = pending.slice(0, newline).replace(/\r$/u, '')
      pending = pending.slice(newline + 1)
      if (!discarding && line.length <= 65_536) emit(line)
      else onLine('[engine output line omitted: too long]')
      discarding = false
    }
    if (pending.length > 65_536) {
      pending = ''
      discarding = true
    }
  }
  return {
    write(chunk) { consume(decoder.write(chunk)) },
    end() {
      consume(decoder.end())
      if (discarding) onLine('[engine output line omitted: too long]')
      else if (pending) emit(pending)
      pending = ''
    },
  }
}
