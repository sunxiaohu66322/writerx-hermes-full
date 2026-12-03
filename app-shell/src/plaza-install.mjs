/** Trusted loopback half of the WriterX Plaza install transaction. */

function endpoint(port, path) {
  if (!Number.isInteger(port) || port <= 0) {
    throw Object.assign(new Error('本机技能服务尚未就绪，请稍后重试。'), { code: 'HOST_NOT_READY' })
  }
  return `http://127.0.0.1:${port}${path}`
}

/**
 * Install the server-authorized revision without forwarding its completion
 * token to the Host. The Host receives only revision and local transaction
 * fingerprints.
 */
export async function installPlazaSkillOnHost({ port, id, intent, fetchImpl = fetch }) {
  const expected = {
    skillId: intent.skillId,
    skillVersion: intent.skillVersion,
    contentSha256: intent.contentSha256,
    bundleSha256: intent.bundleSha256,
    transactionId: intent.transactionId,
    preparedAt: intent.preparedAt,
  }
  const url = endpoint(port, '/plaza/api/install')
  let response
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id, intent: expected }),
      signal: AbortSignal.timeout(60_000),
      redirect: 'error',
    })
  } catch {
    throw Object.assign(new Error('本机技能安装服务暂时不可用，请稍后重试。'), { code: 'HOST_UNAVAILABLE' })
  }
  const body = await response.json().catch(() => ({}))
  if (!response.ok) {
    throw Object.assign(
      new Error(typeof body?.message === 'string' ? body.message : `技能安装失败（HTTP ${response.status}）`),
      {
        code: typeof body?.code === 'string' ? body.code : 'PLAZA_INSTALL_FAILED',
        details: body?.details,
        retryable: body?.retryable === true,
      },
    )
  }
  return body
}

/** Read the local Host list once; a reconciliation batch reuses this snapshot. */
export async function listPlazaInstalledOnHost({ port, fetchImpl = fetch }) {
  const response = await fetchImpl(endpoint(port, '/plaza/api/installed'), {
    signal: AbortSignal.timeout(10_000),
    redirect: 'error',
  })
  const body = await response.json().catch(() => ({}))
  if (!response.ok || !Array.isArray(body?.items)) throw new Error('本机技能清单暂时不可用')
  return body.items
}

/** Return the exact manifest written by this local transaction, if present. */
export function plazaInstalledManifest(items, expected) {
  const expectedSha = expected.bundleSha256 || expected.contentSha256
  return items.find(item => item?.id === expected.skillId
    && item?.version === expected.skillVersion
    && item?.sha256 === expectedSha
    && item?.installTransactionId === expected.transactionId) ?? null
}

/** Convenience single-check API used after an ambiguous loopback response. */
export async function plazaInstalledManifestOnHost({ port, expected, fetchImpl = fetch }) {
  return plazaInstalledManifest(await listPlazaInstalledOnHost({ port, fetchImpl }), expected)
}
