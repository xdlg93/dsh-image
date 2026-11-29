/**
 * A stand-in Host context for driving `dsh-image` without a running Harness.
 *
 * `apply(ctx, config)` only ever reaches for four things: `ctx.inject`,
 * `ctx.effect`, `ctx.tools.register`, and `ctx.get(name)` for optional
 * services. This file supplies exactly those, plus the `exec` context the
 * registered tool receives when it runs.
 *
 * Resolution note: the plugin imports `@deepseek-ai/dsh-tools` and
 * `@deepseek-ai/schemastery`, which live beside the installed `dsh` CLI rather
 * than beside this checkout. `anchor-resolver.mjs` redirects those imports
 * there, so a test runs against the same copies the Host loads.
 */
import { join } from 'node:path'

/** The stub currently installed, so a second install cannot nest. */
let activeStub

/** The services a fake context provides, and therefore the only injectable names. */
const PROVIDED_SERVICES = new Set(['workingDirectory', 'systemPrompt', 'webServer', 'tools'])

/**
 * Build a context that records what the plugin registers.
 * @param options.services Optional service overrides keyed by service name.
 * @param options.cwd Session working directory reported to the tool.
 * @returns The fake context plus the registries the assertions read.
 */
export function createFakeContext(options = {}) {
  const { services = {}, cwd = process.cwd() } = options
  const sections = []
  const tools = new Map()
  const routes = []
  const disposers = []
  const skippedInjections = []

  // Mirrors WorkingDirectoryService.get (and the Harness's own test fixture):
  // the Session's own directory wins, and defaultDirectory is only the
  // fallback. Returning `cwd` for both branches would make the distinction
  // that workingDirectoryOf() exists to draw invisible to every test.
  const workingDirectory = {
    defaultDirectory: cwd,
    // The real service hands back the canonical path (fs.processPath), so a
    // Session opened through a symlinked directory reports the real target.
    get: session => {
      const raw = session?.header?.cwd ?? cwd
      try { return realpathSync(raw) } catch { return raw }
    },
  }

  const ctx = {
    /** Optional services by name; absent means `ctx.get` returns undefined. */
    get(name) {
      if (name in services) return services[name]
      if (name === 'workingDirectory') return workingDirectory
      return undefined
    },
    /**
     * Services the plugin reads as `ctx.<name>` rather than through `ctx.get`.
     * The Host mixes these onto the context; the fake supplies the same shape.
     */
    workingDirectory,
    /**
     * Run the callback once the requested services are available.
     *
     * This mirrors the Host: cordis starts a plugin body only when every
     * declared dependency resolves, so a plugin that names a dependency it does
     * not actually provide registers nothing. Firing unconditionally would hide
     * exactly that mistake, which is why an unknown name is recorded as a
     * skipped injection rather than silently satisfied.
     */
    inject(deps, callback) {
      const names = Array.isArray(deps) ? deps : Object.keys(deps ?? {})
      const missing = names.filter(name => !PROVIDED_SERVICES.has(name) && !(name in services))
      if (missing.length > 0) {
        skippedInjections.push({ deps: names, missing })
        return { then: resolve => Promise.resolve().then(resolve) }
      }
      callback(ctx)
      return { then: resolve => Promise.resolve().then(resolve) }
    },
    /** Register a disposable effect; the returned disposer is recorded. */
    effect(factory) {
      const dispose = factory()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    systemPrompt: {
      section(section) {
        sections.push(section)
        return () => {}
      },
    },
    webServer: {
      // The Host rejects a second route on the same kind and path
      // (webserver: duplicate <kind> route "<path>"); accepting it silently
      // would let a plugin ship a route the Host would refuse to mount.
      register(route) {
        if (routes.some(existing => existing.kind === route.kind && existing.path === route.path)) {
          throw new Error(`webserver: duplicate ${route.kind} route "${route.path}"`)
        }
        routes.push(route)
        return () => {
          const at = routes.indexOf(route)
          if (at !== -1) routes.splice(at, 1)
        }
      },
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => {}
      },
    },
  }

  return { ctx, sections, tools, routes, disposers, skippedInjections, cwd }
}

/**
 * The `exec` context one tool call receives.
 * @param options.cwd Session working directory.
 * @param options.signal Abort signal; defaults to a live one.
 * @returns A minimal tool run context.
 */
export function createExec(options = {}) {
  const { cwd = process.cwd(), signal = new AbortController().signal } = options
  // `header.cwd` is where the Session records its directory; the working
  // directory service reads it from there.
  return {
    signal,
    agent: { session: { id: 'test-session', header: { cwd } } },
  }
}

/**
 * Replace `globalThis.fetch` for the duration of one test.
 * @param handler Receives `(url, init)` and returns a `Response`.
 * @returns A record of the calls plus a restore function.
 */
export function stubFetch(handler, options = {}) {
  const { t } = options
  if (activeStub !== undefined) {
    // A second install would capture the first stub as its "original" and make
    // the first restore() reinstall the poison. Fail instead of nesting.
    throw new Error('stubFetch: a stub is already installed; restore it before installing another')
  }
  const original = globalThis.fetch
  const calls = []
  const stub = async (url, init) => {
    calls.push({ url: String(url), init })
    return handler(String(url), init)
  }
  globalThis.fetch = stub
  activeStub = stub
  const result = {
    calls,
    restore() {
      if (globalThis.fetch !== stub) {
        throw new Error('stubFetch: globalThis.fetch changed while the stub was installed')
      }
      globalThis.fetch = original
      if (activeStub === stub) activeStub = undefined
    },
  }
  // A test that throws before its own t.after still gets the real fetch back.
  if (t !== undefined) t.after(() => { if (activeStub === stub) result.restore() })
  return result
}

/**
 * A JSON response helper for the fetch stub.
 * @param body Value serialized as the response body.
 * @param status HTTP status; defaults to 200.
 */
export function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}
