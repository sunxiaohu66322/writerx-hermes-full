// The engine's command line and the launcher patch overlays the shell hands it (`dsh --patch <file>`, applied after
// the profile's own cordis.patch.yml, so the person's own patch layer stays untouched).

/** The longest delay Node's timers accept (2^31 − 1 ms, about 24.8 days); a longer one fires at once. */
export const LONGEST_TIMER_MS = 2_147_483_647

/**
 * The dsh command line for the product's web engine. The dsh launcher reads only its own flags (`--profile`,
 * `--patch`) and hands everything from the first token it does not know on to the booted web app; so every
 * `--patch` must come before `--port`, or the overlay never applies and the web app stops on
 * `unknown option '--patch'` (harness apps/cli/src/args.ts).
 * `--no-open`: the shell owns the product window on this URL; a system browser on the same GUI is a duplicate.
 * @param {{ entry: string, profile: string, port: number, patches?: string[] }} options patches: overlay files, in order
 * @returns {string[]} the arguments after the node executable
 */
export function engineArguments({ entry, profile, port, patches = [] }) {
  return [entry, '--profile', profile, ...patches.flatMap(file => ['--patch', file]), '--port', String(port), '--no-open']
}

/**
 * The overlay for a shipped payload (app\<build>\ started by the boot, or a packaged resources\ layout).
 *
 * The Web bundle always mounts `client-hmr`, which stat-polls every client plugin's `lib/client.js` twice a second
 * and hot-swaps the plugin in the open workbench when its mtime, ctime or size changes. That only serves a
 * development rebuild watcher (`pnpm run dev:web`). In a shipped copy nothing rebuilds bundles, but the updater
 * hard-links every unchanged file of the running build into the next one (and later deletes old builds' twins),
 * and on NTFS each new or removed link changes the file's ctime. smoke-update-e2e caught the result: while build
 * 1.0.3 was assembled next to the running 1.0.2, all 83 client plugins were hot-swapped at once, the workbench
 * threw `SlotAssemblyError: scope 'session-maybe' rendered without an installed adapter` and stayed blank.
 *
 * So a shipped copy polls at the longest timer Node allows, which in practice never fires; the `/plugins/events`
 * channel that carries live plugin-graph changes is a separate part of `client-hmr` and keeps working.
 * (A patch on an existing id replaces that row's whole config; `pollIntervalMs` is all `client-hmr` has.)
 * @returns {string} the YAML patch list
 */
export function shippedPayloadPatch() {
  return [
    '# Written by the WriterX Hermes shell at each start of a shipped copy (src/engine-patches.mjs).',
    '# No bundle rebuild watcher runs here: hard links the updater adds or removes would otherwise read as',
    '# rebuilt client bundles and hot-swap every plugin in the open workbench.',
    '- id: client-hmr',
    '  config:',
    `    pollIntervalMs: ${LONGEST_TIMER_MS}`,
    '',
  ].join('\n')
}
