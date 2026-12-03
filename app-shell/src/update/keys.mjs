/**
 * Ed25519 helpers shared by the release tools and the in-shell updater.
 *
 * Public keys travel as the bare 32-byte key in base64 (boot/update-keys.json),
 * so they are short enough to hard-code and compare by eye. Node only accepts
 * DER/PEM, hence the fixed SPKI prefix.
 *
 * Every verify path returns false instead of throwing: a malformed signature,
 * key list or message must never take the updater down, it just fails closed.
 */
import crypto from 'node:crypto'

/** DER SPKI header for an Ed25519 public key; the 32 raw key bytes follow it. */
export const ED25519_SPKI_PREFIX = '302a300506032b6570032100'

const SPKI_PREFIX = Buffer.from(ED25519_SPKI_PREFIX, 'hex')
const INSTALLER_MESSAGE_TAG = 'writerx-hermes-installer:v1'

// Buffer.from(…, 'base64') silently skips junk; only canonical text may name a key or signature.
function strictBase64(text, bytes) {
  if (typeof text !== 'string' || text.length !== Math.ceil(bytes / 3) * 4) return null
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return null
  const decoded = Buffer.from(text, 'base64')
  if (decoded.length !== bytes || decoded.toString('base64') !== text) return null
  return decoded
}

function toBytes(bytes) {
  if (Buffer.isBuffer(bytes)) return bytes
  if (bytes instanceof Uint8Array) return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (typeof bytes === 'string') return Buffer.from(bytes, 'utf8')
  throw new TypeError('Expected bytes')
}

function asPrivateKey(privateKey) {
  const key = privateKey instanceof crypto.KeyObject ? privateKey : crypto.createPrivateKey(privateKey)
  if (key.type !== 'private' || key.asymmetricKeyType !== 'ed25519') throw new Error('Update signing key must be an Ed25519 private key')
  return key
}

/**
 * Turn a base64 raw Ed25519 public key (32 bytes) into a KeyObject.
 * @param {string} base64Raw
 * @returns {crypto.KeyObject}
 */
export function publicKeyFromRaw(base64Raw) {
  const raw = strictBase64(base64Raw, 32)
  if (!raw) throw new Error('Invalid Ed25519 public key: expected 32 bytes of canonical base64')
  return crypto.createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: 'der', type: 'spki' })
}

/**
 * Base64 of the raw 32-byte public key, from a public/private KeyObject or PEM text.
 * @param {crypto.KeyObject | string | Buffer} key
 * @returns {string}
 */
export function rawFromPublicKey(key) {
  let publicKey
  if (key instanceof crypto.KeyObject) publicKey = key.type === 'public' ? key : crypto.createPublicKey(key)
  else publicKey = crypto.createPublicKey(key)
  if (publicKey.asymmetricKeyType !== 'ed25519') throw new Error('Not an Ed25519 key')
  const der = publicKey.export({ format: 'der', type: 'spki' })
  if (der.length !== SPKI_PREFIX.length + 32 || !der.subarray(0, SPKI_PREFIX.length).equals(SPKI_PREFIX)) throw new Error('Unexpected Ed25519 SPKI encoding')
  return der.subarray(SPKI_PREFIX.length).toString('base64')
}

/**
 * Ed25519 signature over the exact bytes, as base64 (88 characters).
 * @param {crypto.KeyObject | string | Buffer} privateKey KeyObject or PKCS8 PEM
 * @param {Buffer | Uint8Array | string} bytes strings are signed as UTF-8
 * @returns {string}
 */
export function signBytes(privateKey, bytes) {
  return crypto.sign(null, toBytes(bytes), asPrivateKey(privateKey)).toString('base64')
}

/**
 * True when any of the raw public keys verifies the signature. Trying every key
 * is what lets a key change happen: a runtime that lists the old and the new key
 * accepts both, and the old key stays trusted until a runtime without it is installed.
 * Malformed input of any kind yields false, never an exception.
 * @param {Buffer | Uint8Array | string} bytes
 * @param {string} sigBase64
 * @param {string[]} rawKeys base64 raw public keys
 * @returns {boolean}
 */
export function verifyBytes(bytes, sigBase64, rawKeys) {
  try {
    const signature = strictBase64(sigBase64, 64)
    if (!signature || !Array.isArray(rawKeys)) return false
    const data = toBytes(bytes)
    for (const raw of rawKeys) {
      let key
      try { key = publicKeyFromRaw(raw) } catch { continue }
      if (crypto.verify(null, data, key, signature)) return true
    }
    return false
  } catch {
    return false
  }
}

/**
 * The exact text the installer signature covers (spec §4):
 * `writerx-hermes-installer:v1\n<product>\n<build>\n<sha256>\n`.
 * Fields are validated so no two inputs can produce the same message.
 * @param {{ product: string, build: number, sha256: string }} info
 * @returns {string}
 */
export function installerMessage({ product, build, sha256 } = {}) {
  if (typeof product !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(product)) throw new Error('Invalid installer product')
  if (!Number.isSafeInteger(build) || build <= 0) throw new Error('Invalid installer build')
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) throw new Error('Invalid installer sha256')
  return `${INSTALLER_MESSAGE_TAG}\n${product}\n${build}\n${sha256}\n`
}

/**
 * Sign the installer descriptor; the result goes into the release entry's `installer.sig`.
 * @param {crypto.KeyObject | string | Buffer} privateKey
 * @param {{ product: string, build: number, sha256: string }} info
 * @returns {string} base64 signature
 */
export function signInstaller(privateKey, info) {
  return signBytes(privateKey, Buffer.from(installerMessage(info), 'utf8'))
}

/**
 * Verify an installer signature against the built-in keys; false on any malformed input.
 * @param {{ product: string, build: number, sha256: string }} info
 * @param {string} sigBase64
 * @param {string[]} rawKeys
 * @returns {boolean}
 */
export function verifyInstaller(info, sigBase64, rawKeys) {
  let message
  try { message = installerMessage(info) } catch { return false }
  return verifyBytes(Buffer.from(message, 'utf8'), sigBase64, rawKeys)
}
