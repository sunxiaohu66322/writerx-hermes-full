// The product profile: `$DSH_HOME/profiles/hermes`.
//
// dsh composes a running tree from a PROFILE — a directory holding a
// package.json whose `dsh.profile.bundles` lists ordered bundle layers, plus a
// node_modules from which out-of-tree plugins resolve (in-box `@deepseek-ai/*`
// packages resolve through the launcher-maintained `profiles/node_modules`
// fallback). `dsh plugin --profile <name> add <pkg>` is the pnpm-driven way to
// populate one; the shell cannot assume pnpm on a user's machine, so it writes
// the same shape itself: the manifest, and one directory junction per product
// package (the same mechanism dsh uses for its own fallback links).
//
// Pure Node, electron-free: unit-tested by scripts/smoke-profile.mjs and
// scripts/profile-links.test.mjs.
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { REPO_ROOT } from './product-packages.mjs'

/** The product profile name (`dsh --profile hermes`). */
export const PROFILE_NAME = 'hermes'

/** The scope every product package is published under; only links in it are ever retired. */
const PRODUCT_SCOPE = '@writerx'

/** Where a development run links product packages from: the repository's packages tree. */
const REPO_PACKAGES = join(REPO_ROOT, 'packages')

/**
 * The product's bundle layers, in application order: the harness's own web
 * GUI composition, then the WriterX Hermes product bundle on top.
 */
export const PRODUCT_BUNDLES = Object.freeze([
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-web-app',
  '@writerx/dsh-hermes-app',
])

/**
 * Whether this home has never finished a launch of the product: the profile's
 * manifest is only ever written by {@link ensureProfile}, so its absence means
 * a new install (ask before calling ensureProfile).
 * @param {object} options
 * @param {string} options.dshHome - the product's DSH_HOME.
 * @param {string} [options.name] - profile name (default: PROFILE_NAME).
 * @returns {boolean}
 */
export function isNewProfile({ dshHome, name = PROFILE_NAME }) {
  return !existsSync(join(dshHome, 'profiles', name, 'package.json'))
}

const PATCH_TEMPLATE = `# 你的个人覆盖层（在产品 bundle 之后应用）：一个 YAML 数组，元素是 loader patch 行
# （按 id 覆盖 config、disabled、insert 列表）。留空即为不覆盖。
[]
`

/**
 * Ensure the product profile exists and points at the given product packages.
 * Idempotent: re-running with the same inputs changes nothing.
 * @param {object} options
 * @param {string} options.dshHome - the product's DSH_HOME.
 * @param {{ name: string, dir: string }[]} options.packages - product packages to link into the profile's node_modules (name → absolute directory).
 * @param {readonly string[]} [options.bundles] - bundle layers to guarantee, in order (default: PRODUCT_BUNDLES).
 * @param {string} [options.name] - profile name (default: PROFILE_NAME).
 * @param {readonly string[]} [options.productTrees] - directories product packages are linked from besides an engine closure (default: the repository's packages tree); a retired package's link into one of them is removed.
 * @returns {{ dir: string, manifestPath: string, links: string[], removed: string[] }} where things landed, and the retired product packages whose links were removed.
 */
export function ensureProfile({ dshHome, packages, bundles = PRODUCT_BUNDLES, name = PROFILE_NAME, productTrees = [REPO_PACKAGES] }) {
  const dir = join(dshHome, 'profiles', name)
  mkdirSync(dir, { recursive: true })

  const manifestPath = join(dir, 'package.json')
  const manifest = readManifest(manifestPath) ?? { name: `dsh-profile-${name}`, private: true, dependencies: {} }
  // Product-owned layers first, in our order; anything a person added through
  // `dsh plugin add` (which appends bundle-declaring deps) stays after them.
  const existing = Array.isArray(manifest.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : []
  const merged = [...bundles, ...existing.filter(b => typeof b === 'string' && !bundles.includes(b))]
  manifest.dsh = { ...(manifest.dsh ?? {}), profile: { ...(manifest.dsh?.profile ?? {}), bundles: merged } }
  writeFileSync(manifestPath, JSON.stringify(manifest, undefined, 2) + '\n')

  const patchPath = join(dir, 'cordis.patch.yml')
  if (!existsSync(patchPath)) writeFileSync(patchPath, PATCH_TEMPLATE)

  const links = []
  for (const pkg of packages) {
    if (!existsSync(join(pkg.dir, 'package.json'))) {
      throw new Error(`product package ${pkg.name} not found at ${pkg.dir} (not built / not bundled?)`)
    }
    const link = join(dir, 'node_modules', pkg.name)
    mkdirSync(dirname(link), { recursive: true })
    ensureJunction(link, resolve(pkg.dir))
    links.push(link)
  }
  const removed = removeRetiredLinks(join(dir, 'node_modules'), packages, productTrees)
  return { dir, manifestPath, links, removed }
}

/** Compare names and paths the way the filesystem does on this platform. */
function fold(value) {
  return process.platform === 'win32' ? value.toLowerCase() : value
}

/**
 * Remove the links of product packages the current build no longer ships.
 * Each build links its packages from its own payload, so a package dropped in
 * a later build would otherwise stay linked to an old build directory (and
 * keep loading from it) or dangle once that directory is cleared away.
 *
 * Only a link directly under node_modules/@writerx whose package is not in
 * `packages` goes, and only when its target is gone or lies where the product
 * itself links from: an engine closure (…/dsh/node_modules/@writerx/…) or one
 * of `productTrees`. Real directories, files, other scopes, a linked scope
 * folder, and links a person made elsewhere (`dsh plugin add` lands in pnpm's
 * own store) are never touched.
 * @returns {string[]} the package names whose links were removed.
 */
function removeRetiredLinks(modulesDir, packages, productTrees) {
  const scopeDir = join(modulesDir, PRODUCT_SCOPE)
  let scope
  try {
    scope = lstatSync(scopeDir)
  } catch {
    return []
  }
  if (!scope.isDirectory()) return []
  const current = new Set(packages.map(pkg => fold(pkg.name)))
  const removed = []
  for (const entry of readdirSync(scopeDir)) {
    const name = `${PRODUCT_SCOPE}/${entry}`
    if (current.has(fold(name))) continue
    const link = join(scopeDir, entry)
    try {
      if (!lstatSync(link).isSymbolicLink()) continue
      const target = resolve(dirname(link), readlinkSync(link).replace(/^\\\\\?\\/u, ''))
      if (!dangles(link) && !productOwnedTarget(target, productTrees)) continue
      unlinkSync(link)
      removed.push(name)
    } catch {
      // Best effort: a link that cannot be read or removed now is tried again on the next start.
    }
  }
  return removed
}

/** Whether a link's target no longer exists. */
function dangles(link) {
  try {
    statSync(link)
    return false
  } catch (error) {
    return error?.code === 'ENOENT' || error?.code === 'ENOTDIR'
  }
}

/** Whether a link target is somewhere the product links its own packages from. */
function productOwnedTarget(target, productTrees) {
  const parts = fold(target).split(/[\\/]+/u)
  for (let i = 0; i + 3 < parts.length; i++) {
    if (parts[i] === 'dsh' && parts[i + 1] === 'node_modules' && parts[i + 2] === PRODUCT_SCOPE) return true
  }
  return productTrees.some(tree => {
    const rel = relative(fold(resolve(tree)), fold(target))
    return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
  })
}

function readManifest(path) {
  if (!existsSync(path)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
  } catch {
    // A corrupt manifest is rewritten from scratch: the profile is product-owned.
    return undefined
  }
}

/** Compare two link targets the way the filesystem does on this platform. */
function sameTarget(a, b) {
  const na = resolve(a)
  const nb = resolve(b)
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb
}

/**
 * Ensure `link` is a directory junction (symlink on POSIX) to `target`,
 * replacing a wrong or dangling one; a real directory in the way throws
 * rather than being deleted.
 */
function ensureJunction(link, target) {
  let stat
  try {
    stat = lstatSync(link)
  } catch {
    stat = undefined
  }
  if (stat !== undefined) {
    if (!stat.isSymbolicLink()) {
      throw new Error(`${link} exists and is not a link; remove it so the shell can manage the product profile`)
    }
    if (sameTarget(readlinkSync(link), target)) return
    unlinkSync(link)
  }
  // 'junction' needs no privilege on Windows and is ignored elsewhere.
  symlinkSync(target, link, 'junction')
}
