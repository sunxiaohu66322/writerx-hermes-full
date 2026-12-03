// Private read-only account channel from the desktop owner to its child Host.
// The random capability is launch-only; it never enters settings or the renderer.
import { createServer } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { normalizeEntitlement } from './membership.mjs'

/** Project only membership facts, even if the account owner's response grows. */
function publicSnapshot(value) {
  return {
    loggedIn: value.loggedIn,
    accountId: value.accountId,
    accountEpoch: value.accountEpoch,
    hubOrigin: value.hubOrigin,
    checkedAt: value.checkedAt,
    gatingMode: value.gatingMode,
    entitlement: normalizeEntitlement(value.entitlement),
    models: (value.models ?? []).map(({ id, tier }) => ({ id, tier })),
  }
}

/** Start a loopback-only reader for the child Host. @param {{readSnapshot:()=>Promise<object>}} options @returns {Promise<{token:string,url:string,close:()=>Promise<void>}>} */
export async function startEntitlementBridge({ readSnapshot }) {
  const token = randomBytes(32).toString('base64url')
  const expected = Buffer.from(`Bearer ${token}`)
  const server = createServer(async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
      res.end(JSON.stringify(body))
    }
    const received = Buffer.from(req.headers.authorization ?? '')
    if (req.headers.origin !== undefined || received.length !== expected.length || !timingSafeEqual(received, expected)) {
      return send(403, { code: 'FORBIDDEN', message: '请求未授权' })
    }
    if (req.method !== 'GET' || req.url !== '/entitlements') return send(404, { code: 'NOT_FOUND' })
    try { return send(200, publicSnapshot(await readSnapshot())) }
    catch { return send(503, { code: 'ENTITLEMENT_UNAVAILABLE', message: '暂时无法确认会员权益' }) }
  })
  server.requestTimeout = 10_000
  server.headersTimeout = 10_000
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() })
  })
  const { port } = server.address()
  return {
    token, url: `http://127.0.0.1:${port}/entitlements`,
    close: () => new Promise(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    }),
  }
}
