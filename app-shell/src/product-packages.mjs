// The product's own harness packages — the ones the shell links into the
// `hermes` profile (see profile.mjs) and the packager copies into the engine
// closure's node_modules. One list, two consumers, so they cannot drift.
//
// `dir` is repository-relative (dev layout); the packaged layout mirrors the
// package NAME under the closure's node_modules
// (`resources/dsh/node_modules/@writerx/<pkg>`), beside the @deepseek-ai/*
// packages they import.
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** Repository root (this file lives at apps/desktop/src/). */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')

/** Product packages, in no particular order (resolution is by name). */
export const PRODUCT_PACKAGES = Object.freeze([
  { name: '@writerx/dsh-hermes-app', dir: 'packages/bundle/hermes-app' },
  { name: '@writerx/dsh-hermes-presets', dir: 'packages/host/hermes-presets' },
  { name: '@writerx/writing-metrics', dir: 'packages/shared/writing-metrics' },
  { name: '@writerx/image-gen', dir: 'packages/shared/image-gen' },
  { name: '@writerx/dsh-system-skills', dir: 'packages/host/system-skills' },
  { name: '@writerx/dsh-entitlements', dir: 'packages/host/entitlements' },
  { name: '@writerx/dsh-hub-task-client', dir: 'packages/host/hub-task-client' },
  { name: '@writerx/dsh-client-ui-brand', dir: 'packages/client/ui-brand' },
  { name: '@writerx/dsh-client-ui-background', dir: 'packages/client/ui-background' },
  { name: '@writerx/dsh-client-ui-author-mode', dir: 'packages/client/ui-author-mode' },
  { name: '@writerx/dsh-client-ui-novel-shelf', dir: 'packages/client/ui-novel-shelf' },
  { name: '@writerx/dsh-client-ui-book-library', dir: 'packages/client/ui-book-library' },
  { name: '@writerx/dsh-client-ui-account', dir: 'packages/client/ui-account' },
  { name: '@writerx/dsh-client-ui-models', dir: 'packages/client/ui-models' },
  { name: '@writerx/dsh-client-ui-model-picker', dir: 'packages/client/ui-model-picker' },
  { name: '@writerx/dsh-client-ui-composer-writing', dir: 'packages/client/ui-composer-writing' },
  { name: '@writerx/dsh-client-ui-writing-triggers', dir: 'packages/client/ui-writing-triggers' },
  { name: '@writerx/dsh-client-ui-creation-tools', dir: 'packages/client/ui-creation-tools' },
  { name: '@writerx/dsh-hub-context-guard', dir: 'packages/host/hub-context-guard' },
  { name: '@writerx/dsh-hub-charge', dir: 'packages/host/hub-charge' },
  { name: '@writerx/dsh-llm-stream-guard', dir: 'packages/host/llm-stream-guard' },
  { name: '@writerx/dsh-model-adapters', dir: 'packages/host/model-adapters' },
  { name: '@writerx/dsh-web-search-hub', dir: 'packages/host/web-search-hub' },
  { name: '@writerx/dsh-tool-writing', dir: 'packages/host/tool-writing' },
  { name: '@writerx/dsh-plaza', dir: 'packages/host/plaza' },
  { name: '@writerx/dsh-book-source', dir: 'packages/host/book-source' },
  { name: '@writerx/dsh-book-history', dir: 'packages/host/book-history' },
  { name: '@writerx/dsh-decompose', dir: 'packages/host/decompose' },
  { name: '@writerx/dsh-naming', dir: 'packages/host/naming' },
  { name: '@writerx/dsh-style-distill', dir: 'packages/host/style-distill' },
  { name: '@writerx/dsh-client-ui-plaza', dir: 'packages/client/ui-plaza' },
  { name: '@writerx/dsh-rankscan', dir: 'packages/host/rankscan' },
  { name: '@writerx/dsh-client-ui-rankscan', dir: 'packages/client/ui-rankscan' },
])

/**
 * Resolve the product packages to absolute directories for one layout.
 * @param {string | undefined} pluginsRoot - packaged layout: the node_modules directory holding the packages (the engine closure's); undefined for the dev (repository) layout.
 * @returns {{ name: string, dir: string }[]}
 */
export function resolveProductPackages(pluginsRoot) {
  return PRODUCT_PACKAGES.map(pkg => ({
    name: pkg.name,
    dir: pluginsRoot === undefined
      ? path.join(REPO_ROOT, pkg.dir)
      : path.join(pluginsRoot, ...pkg.name.split('/')),
  }))
}
