/**
 * Resolve the plugin's bare imports from the DSH installation anchor.
 *
 * `dsh-image/index.js` imports `@deepseek-ai/dsh-tools` and
 * `@deepseek-ai/schemastery`. In a running Host those resolve because the
 * plugin is loaded through the CLI's module graph. Loaded from this checkout
 * directly, they do not, and the import fails before any test body runs.
 *
 * This hook rewrites only those two specifiers, and only when the normal
 * resolution fails, so the tests exercise the real `index.js` unmodified.
 *
 * Register it before importing the plugin:
 *
 *     import { register } from 'node:module'
 *     register('./helpers/anchor-resolver.mjs', import.meta.url)
 */
import { createRequire } from 'node:module'
import { existsSync, realpathSync } from 'node:fs'
import { join, resolve as resolvePath, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

/** The DSH CLI installation the plugin's bare imports resolve from. */
const ANCHOR = process.env.DSH_INSTALL_ANCHOR ?? defaultAnchor()

/**
 * Locate the installed dsh CLI without a machine-specific constant.
 *
 * The checkout that hosts this repository usually sits beside the DSH
 * installation, so a sibling `deepseek-harness/apps/cli` is the first guess and
 * the grandparent one the second. `DSH_INSTALL_ANCHOR` always wins, and a
 * candidate that supplies nothing fails loudly instead of resolving elsewhere.
 * @returns Absolute path of the candidate CLI directory.
 */
function defaultAnchor() {
  const here = resolvePath(import.meta.dirname, '..', '..', '..')
  const candidates = [
    join(here, '..', 'deepseek-harness', 'apps', 'cli'),
    join(here, '..', '..', 'deepseek-harness', 'apps', 'cli'),
  ]
  return candidates.find(candidate => existsSync(join(candidate, 'package.json'))) ?? candidates[0]
}

/** Packages the plugin imports and the Host supplies. */
const ANCHORED = new Set([
  '@deepseek-ai/dsh-tools',
  '@deepseek-ai/schemastery',
  '@deepseek-ai/cordis',
])

/** File URLs already resolved, so each package is looked up once. */
const cache = new Map()

/**
 * Resolve one anchored package to a file URL.
 * @param specifier Bare package name.
 * @returns The module's file URL.
 */
function anchorUrl(specifier) {
  const hit = cache.get(specifier)
  if (hit !== undefined) return hit
  if (!existsSync(join(ANCHOR, 'package.json'))) {
    throw new Error(
      `anchor-resolver: no package.json under ${ANCHOR}; set DSH_INSTALL_ANCHOR to the installed `
      + `dsh CLI directory (the one whose node_modules holds @deepseek-ai/dsh-tools)`,
    )
  }
  const require = createRequire(join(ANCHOR, 'package.json'))
  const resolved = require.resolve(specifier)
  // createRequire falls through to NODE_PATH and the global paths when the
  // anchor cannot supply a package, so a wrong anchor silently resolves
  // somewhere else. Require the hit to be reachable from the anchor: either
  // inside it, or the target of a symlink the anchor's node_modules holds
  // (this checkout links its own packages that way).
  const link = join(ANCHOR, 'node_modules', specifier)
  const fromAnchor = resolvePath(resolved).startsWith(resolvePath(ANCHOR) + sep)
  const linkTarget = existsSync(link) ? resolvePath(realpathSync(link)) : undefined
  const viaAnchorLink = linkTarget !== undefined
    && resolvePath(resolved).startsWith(linkTarget + sep)
  if (!fromAnchor && !viaAnchorLink) {
    throw new Error(
      `anchor-resolver: ${specifier} resolved to ${resolved}, which neither lives under the anchor `
      + `${ANCHOR} nor comes from a link in its node_modules; the anchor cannot supply it`,
    )
  }
  const url = pathToFileURL(resolved).href
  cache.set(specifier, url)
  return url
}

/**
 * Module resolve hook. Delegates everything it does not anchor.
 * @param specifier The requested specifier.
 * @param context Resolution context from Node.
 * @param next The default resolver.
 */
export async function resolve(specifier, context, next) {
  if (ANCHORED.has(specifier)) {
    return { url: anchorUrl(specifier), shortCircuit: true }
  }
  try {
    return await next(specifier, context)
  } catch (error) {
    // A relative or builtin specifier keeps its original failure.
    if (!specifier.startsWith('@') || specifier.startsWith('@/')) throw error
    throw error
  }
}
