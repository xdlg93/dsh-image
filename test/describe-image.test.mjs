/**
 * Behaviour tests for `describe_image`.
 *
 * Each test asserts what a caller can observe: the value the tool returns, the
 * error it raises, or the bytes it sends to the vision endpoint. Nothing here
 * reaches into the plugin's internals, so a refactor that keeps behaviour keeps
 * these tests green.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { mkdtemp, mkdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

register('./helpers/anchor-resolver.mjs', import.meta.url)

const {
  createFakeContext,
  createExec,
  stubFetch,
  jsonResponse,
} = await import('./helpers/fake-context.mjs')

const plugin = await import('../index.js')

/** A 1x1 PNG, enough for the signature check. */
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

/** Configuration with an explicit endpoint and key so no ambient state leaks in. */
const BASE_CONFIG = {
  visionProvider: 'test-provider',
  visionModel: 'test-vision-model',
  requestTimeoutMs: 5000,
  maxImageMb: 10,
  baseURL: 'https://vision.test/v1',
  apiKeyEnv: 'DSH_IMAGE_TEST_KEY',
}

/** A successful chat-completions body carrying `text`. */
function completion(text, extra = {}) {
  return {
    choices: [{ message: { content: text }, finish_reason: 'stop', ...extra }],
  }
}

/**
 * Boot the plugin against a fake context and return its `describe_image` tool.
 * @param options.config Configuration overrides.
 * @param options.services Extra Host services.
 * @param options.cwd Session working directory.
 */
function boot(options = {}) {
  const { config = {}, services = {}, cwd } = options
  const fake = createFakeContext({ services, cwd })
  plugin.apply(fake.ctx, { ...BASE_CONFIG, ...config })
  const tool = fake.tools.get('describe_image')
  assert.ok(tool, 'apply() must register the describe_image tool')
  return { ...fake, tool }
}

/** Run the tool with the given arguments. */
function run(tool, args, execOptions = {}) {
  return tool.execute(args, createExec(execOptions))
}

/** A temporary directory that is removed after the test. */
async function tempDir(t, prefix = 'dsh-image-') {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

/** Environment key the tests set for the credential fallback. */
const KEY = 'DSH_IMAGE_TEST_KEY'

/** A different key name, so a provider-route override is observable. */
const ROUTE_KEY = 'DSH_IMAGE_ROUTE_KEY'

test('the plugin loads through the real Host plugin loader', async t => {
  // Every other test calls the exported apply() by hand, which skips cordis's
  // plugin shape and Config validation. A change that broke loading (a renamed
  // export, a bare function export, a Config that rejects the shipped config)
  // would leave those tests green while the plugin never mounts.
  const { Context } = await import('@deepseek-ai/cordis')
  const root = new Context()

  const registered = []
  root.provide('tools', {
    register(definition) {
      registered.push(definition.name)
      return () => {}
    },
  })
  root.provide('workingDirectory', {
    defaultDirectory: process.cwd(),
    get: () => process.cwd(),
  })

  const fiber = root.plugin(plugin, { ...BASE_CONFIG })
  await fiber
  t.after(() => fiber.dispose())

  assert.deepEqual(registered, ['describe_image'])
  // The shipped config must satisfy the plugin's own schema.
  assert.doesNotThrow(() => plugin.Config({ ...BASE_CONFIG }))
})

test('registers the tool, the prompt policy, and the catalogue route', async t => {
  const original = process.env[KEY]
  process.env[KEY] = 'test-key'
  t.after(() => {
    if (original === undefined) delete process.env[KEY]
    else process.env[KEY] = original
  })

  const { sections, routes, tool } = boot()
  assert.equal(tool.name, 'describe_image')
  assert.ok(tool.parameters.properties.path, 'the tool must accept a path')
  assert.ok(tool.parameters.properties.question, 'the tool must accept a question')
  assert.equal(sections.length, 1)
  assert.equal(sections[0].name, 'image:policy')
  assert.match(sections[0].text, /describe_image/u)
  // The section is guidance for the model, so it belongs in the policy band
  // between the plan policy (500) and the tool instructions (800 and up),
  // not among the tool descriptions.
  assert.ok(
    sections[0].order > 500 && sections[0].order < 800,
    `the policy section must sort inside the policy band, got ${String(sections[0].order)}`,
  )
  // The guidance must say the two things the tool depends on being told.
  assert.match(sections[0].text, /local file/u)
  assert.match(sections[0].text, /instead of guessing from the file name/u)
  assert.equal(routes.length, 1)
  assert.equal(routes[0].path, '/dsh-image/models')
})

test('reads an absolute path and returns the vision model answer', async t => {
  const original = process.env[KEY]
  process.env[KEY] = 'test-key'
  t.after(() => {
    if (original === undefined) delete process.env[KEY]
    else process.env[KEY] = original
  })

  const dir = await tempDir(t)
  const image = join(dir, 'picture.png')
  await writeFile(image, PNG_BYTES)

  const fetch = stubFetch(() => jsonResponse(completion('a red square')))
  t.after(() => fetch.restore())

  const { tool } = boot()
  const value = await run(tool, { path: image })

  assert.equal(value.description, 'a red square')
  assert.equal(value.path, image)
  assert.equal(value.mediaType, 'image/png')
  assert.equal(value.bytes, PNG_BYTES.byteLength)
  assert.equal(value.model, 'test-vision-model')
  assert.equal(value.provider, 'test-provider')

  assert.equal(fetch.calls.length, 1)
  assert.equal(fetch.calls[0].url, 'https://vision.test/v1/chat/completions')
})

test('sends the image as a data URL built from the file bytes', async t => {
  const original = process.env[KEY]
  process.env[KEY] = 'test-key'
  t.after(() => {
    if (original === undefined) delete process.env[KEY]
    else process.env[KEY] = original
  })

  const dir = await tempDir(t)
  const image = join(dir, 'picture.png')
  await writeFile(image, PNG_BYTES)

  const fetch = stubFetch(() => jsonResponse(completion('ok')))
  t.after(() => fetch.restore())

  const { tool } = boot()
  await run(tool, { path: image })

  const body = JSON.parse(fetch.calls[0].init.body)
  const parts = body.messages[0].content
  const imagePart = parts.find(part => part.type === 'image_url')
  assert.ok(imagePart, 'the request must carry an image_url part')
  assert.equal(imagePart.image_url.url, `data:image/png;base64,${PNG_BYTES.toString('base64')}`)
})

test('resolves a path relative to the session working directory', async t => {
  const original = process.env[KEY]
  process.env[KEY] = 'test-key'
  t.after(() => {
    if (original === undefined) delete process.env[KEY]
    else process.env[KEY] = original
  })

  const dir = await tempDir(t)
  await writeFile(join(dir, 'relative.png'), PNG_BYTES)

  const fetch = stubFetch(() => jsonResponse(completion('found')))
  t.after(() => fetch.restore())

  const { tool } = boot({ cwd: dir })
  const value = await run(tool, { path: 'relative.png' }, { cwd: dir })

  assert.equal(value.path, join(dir, 'relative.png'))
  assert.equal(value.description, 'found')
})

test('a session opened through a symlinked directory still resolves relative paths', async t => {
  const original = process.env[KEY]
  process.env[KEY] = 'test-key'
  t.after(() => {
    if (original === undefined) delete process.env[KEY]
    else process.env[KEY] = original
  })

  const real = await tempDir(t, 'dsh-real-')
  await writeFile(join(real, 'picture.png'), PNG_BYTES)

  const link = join(await tempDir(t, 'dsh-link-'), 'project')
  await symlink(real, link, 'dir')

  stubFetch(() => jsonResponse(completion('via the link')), { t })
  // The deployment default is an empty directory, distinct from both the
  // process directory and the session's, so only the Session's own directory
  // can produce a hit.
  const deployment = await tempDir(t, 'dsh-deploy-')
  const { tool } = boot({ cwd: deployment })
  const value = await run(tool, { path: 'picture.png' }, { cwd: link })

  // A relative path is joined to the canonical session directory, so the file
  // is found through the real location even though the caller named the link.
  assert.ok(value.path.endsWith(join('picture.png')), `unexpected path ${value.path}`)
  assert.equal(value.bytes, PNG_BYTES.byteLength)
  const reported = await readFile(value.path)
  assert.deepEqual(reported, PNG_BYTES)
})

test('surrounding whitespace in a path is ignored', async t => {
  const original = process.env[KEY]
  process.env[KEY] = 'test-key'
  t.after(() => {
    if (original === undefined) delete process.env[KEY]
    else process.env[KEY] = original
  })

  const dir = await tempDir(t)
  const image = join(dir, 'padded.png')
  await writeFile(image, PNG_BYTES)

  stubFetch(() => jsonResponse(completion('trimmed')), { t })
  const { tool } = boot()
  const value = await run(tool, { path: `  ${image}  ` })

  assert.equal(value.path, image)
})

test('a session directory that differs from the deployment default wins', async t => {
  const original = process.env[KEY]
  process.env[KEY] = 'test-key'
  t.after(() => {
    if (original === undefined) delete process.env[KEY]
    else process.env[KEY] = original
  })

  const deployment = await tempDir(t, 'dsh-deploy-')
  const sessionDir = await tempDir(t, 'dsh-session-')
  // The image exists only in the session directory, so resolving against the
  // deployment default cannot accidentally find it.
  await writeFile(join(sessionDir, 'only-here.png'), PNG_BYTES)

  stubFetch(() => jsonResponse(completion('from the session dir')), { t })
  const { tool } = boot({ cwd: deployment })
  const value = await run(tool, { path: 'only-here.png' }, { cwd: sessionDir })

  assert.equal(value.path, join(sessionDir, 'only-here.png'))
})

test('accepts a file:// URL', async t => {
  const original = process.env[KEY]
  process.env[KEY] = 'test-key'
  t.after(() => {
    if (original === undefined) delete process.env[KEY]
    else process.env[KEY] = original
  })

  const dir = await tempDir(t)
  const image = join(dir, 'url.png')
  await writeFile(image, PNG_BYTES)

  const fetch = stubFetch(() => jsonResponse(completion('via url')))
  t.after(() => fetch.restore())

  const { tool } = boot()
  const value = await run(tool, { path: pathToFileURL(image).href })
  assert.equal(value.path, image)
})

test('picks the newest image in the working directory when no path is given', async t => {
  const original = process.env[KEY]
  process.env[KEY] = 'test-key'
  t.after(() => {
    if (original === undefined) delete process.env[KEY]
    else process.env[KEY] = original
  })

  const dir = await tempDir(t)
  const older = join(dir, 'older.png')
  const newer = join(dir, 'newer.png')
  await writeFile(older, PNG_BYTES)
  await new Promise(resolve => setTimeout(resolve, 20))
  await writeFile(newer, PNG_BYTES)

  const fetch = stubFetch(() => jsonResponse(completion('newest')))
  t.after(() => fetch.restore())

  const { tool } = boot({ cwd: dir })
  const value = await run(tool, {}, { cwd: dir })

  assert.equal(value.path, newer)
})

test('a directory argument picks the newest image inside it', async t => {
  const original = process.env[KEY]
  process.env[KEY] = 'test-key'
  t.after(() => {
    if (original === undefined) delete process.env[KEY]
    else process.env[KEY] = original
  })

  const dir = await tempDir(t)
  const nested = join(dir, 'shots')
  await mkdir(nested)
  await writeFile(join(nested, 'shot.png'), PNG_BYTES)

  const fetch = stubFetch(() => jsonResponse(completion('inside')))
  t.after(() => fetch.restore())

  const { tool } = boot()
  const value = await run(tool, { path: dir })
  assert.equal(value.path, join(nested, 'shot.png'))
})

test('a directory with no image names that directory in the error', async t => {
  const dir = await tempDir(t)
  const empty = join(dir, 'no-images-here')
  await mkdir(empty)

  const { tool } = boot()
  await assert.rejects(
    () => run(tool, { path: empty }),
    (error) => {
      assert.equal(error.name, 'ToolArgsError')
      assert.ok(error.message.includes(empty), `message must name ${empty}: ${error.message}`)
      assert.match(error.message, /no image file found under/u)
      return true
    },
  )
})

test('reports a missing file as an argument error naming the path', async t => {
  const missing = join(tmpdir(), 'definitely-not-here-8f3a.png')
  const { tool } = boot()
  await assert.rejects(
    () => run(tool, { path: missing }),
    (error) => {
      assert.equal(error.name, 'ToolArgsError')
      // The path is the whole remedy: without it the user cannot tell which
      // file the tool tried.
      assert.ok(error.message.includes(missing), `message must name ${missing}: ${error.message}`)
      assert.match(error.message, /no such file/u)
      return true
    },
  )
})

test('reports an empty file as an argument error', async t => {
  const dir = await tempDir(t)
  // A neutral name: a file called `empty.png` would satisfy /empty/ through the
  // path alone, letting the message lose its reason unnoticed.
  const blank = join(dir, 'blank.png')
  await writeFile(blank, Buffer.alloc(0))

  const { tool } = boot()
  await assert.rejects(
    () => run(tool, { path: blank }),
    (error) => {
      assert.equal(error.name, 'ToolArgsError')
      assert.match(error.message, /the file is empty/u)
      return true
    },
  )
})

test('reports an oversized image and names the limit', async t => {
  const dir = await tempDir(t)
  const big = join(dir, 'big.png')
  // 2 MB of PNG signature plus filler, under a 1 MB limit.
  const bytes = Buffer.concat([PNG_BYTES, Buffer.alloc(2 * 1024 * 1024)])
  await writeFile(big, bytes)

  const { tool } = boot({ config: { maxImageMb: 1 } })
  await assert.rejects(
    () => run(tool, { path: big }),
    (error) => {
      assert.equal(error.name, 'ToolArgsError')
      assert.match(error.message, /over the 1 MB limit/u)
      assert.match(error.message, /raise maxImageMb/u)
      return true
    },
  )
})

test('rejects a file whose bytes are not a supported image', async t => {
  const dir = await tempDir(t)
  const notImage = join(dir, 'notes.txt')
  await writeFile(notImage, 'this is not an image')

  const { tool } = boot()
  await assert.rejects(
    () => run(tool, { path: notImage }),
    (error) => {
      assert.equal(error.name, 'ToolArgsError')
      assert.match(error.message, /unsupported image type/u)
      assert.match(error.message, /png, jpeg, webp, or gif/u)
      return true
    },
  )
})

test('identifies the media type from bytes, not the extension', async t => {
  const original = process.env[KEY]
  process.env[KEY] = 'test-key'
  t.after(() => {
    if (original === undefined) delete process.env[KEY]
    else process.env[KEY] = original
  })

  const dir = await tempDir(t)
  // PNG bytes behind a misleading .jpg name.
  const disguised = join(dir, 'actually-png.jpg')
  await writeFile(disguised, PNG_BYTES)

  const fetch = stubFetch(() => jsonResponse(completion('sniffed')))
  t.after(() => fetch.restore())

  const { tool } = boot()
  const value = await run(tool, { path: disguised })
  assert.equal(value.mediaType, 'image/png')
})

test('fails with an actionable message when no API key is configured', async t => {
  const original = process.env[KEY]
  delete process.env[KEY]
  t.after(() => {
    if (original === undefined) delete process.env[KEY]
    else process.env[KEY] = original
  })

  const dir = await tempDir(t)
  const image = join(dir, 'picture.png')
  await writeFile(image, PNG_BYTES)

  const { tool } = boot()
  await assert.rejects(
    () => run(tool, { path: image }),
    (error) => {
      assert.match(error.message, /^describe_image: no API key/u)
      assert.match(error.message, new RegExp(KEY, 'u'))
      return true
    },
  )
})

test('reads the key from the credential store before the environment', async t => {
  const original = process.env[KEY]
  process.env[KEY] = 'environment-key'
  t.after(() => {
    if (original === undefined) delete process.env[KEY]
    else process.env[KEY] = original
  })

  const dir = await tempDir(t)
  const image = join(dir, 'picture.png')
  await writeFile(image, PNG_BYTES)

  const fetch = stubFetch(() => jsonResponse(completion('from store')))
  t.after(() => fetch.restore())

  const { tool } = boot({
    services: {
      credentials: {
        async resolve(ref) {
          return ref === KEY ? { value: 'stored-key' } : undefined
        },
      },
    },
  })
  await run(tool, { path: image })

  const auth = fetch.calls[0].init.headers.Authorization
  assert.equal(auth, 'Bearer stored-key')
})

test('a blank stored credential falls through to the environment', async t => {
  const original = process.env[KEY]
  process.env[KEY] = 'environment-key'
  t.after(() => {
    if (original === undefined) delete process.env[KEY]
    else process.env[KEY] = original
  })

  const dir = await tempDir(t)
  const image = join(dir, 'picture.png')
  await writeFile(image, PNG_BYTES)

  const fetch = stubFetch(() => jsonResponse(completion('fell through')), { t })
  const { tool } = boot({
    services: {
      credentials: {
        // A record that exists but holds only whitespace is not a usable key.
        async resolve() { return { value: '   ' } },
      },
    },
  })
  await run(tool, { path: image })

  assert.equal(fetch.calls[0].init.headers.Authorization, 'Bearer environment-key')
})

test('surfaces the provider error with the status and model', async t => {
  const original = process.env[KEY]
  process.env[KEY] = 'test-key'
  t.after(() => {
    if (original === undefined) delete process.env[KEY]
    else process.env[KEY] = original
  })

  const dir = await tempDir(t)
  const image = join(dir, 'picture.png')
  await writeFile(image, PNG_BYTES)

  const fetch = stubFetch(() => jsonResponse({ error: { message: 'model not found' } }, 404))
  t.after(() => fetch.restore())

  const { tool } = boot()
  await assert.rejects(
    () => run(tool, { path: image }),
    (error) => {
      assert.match(error.message, /HTTP 404/u)
      assert.match(error.message, /at https:\/\/vision\.test\/v1/u)
      assert.match(error.message, /test-vision-model/u)
      assert.match(error.message, /model not found/u)
      return true
    },
  )
})

test('reports an empty answer with the finish reason instead of returning blank text', async t => {
  const original = process.env[KEY]
  process.env[KEY] = 'test-key'
  t.after(() => {
    if (original === undefined) delete process.env[KEY]
    else process.env[KEY] = original
  })

  const dir = await tempDir(t)
  const image = join(dir, 'picture.png')
  await writeFile(image, PNG_BYTES)

  const fetch = stubFetch(() => jsonResponse({
    choices: [{ message: { content: '   ', reasoning_content: 'thinking hard' }, finish_reason: 'length' }],
  }))
  t.after(() => fetch.restore())

  const { tool } = boot()
  await assert.rejects(
    () => run(tool, { path: image }),
    (error) => {
      assert.match(error.message, /returned no answer/u)
      assert.match(error.message, /13 characters of reasoning/u)
      assert.match(error.message, /Raw body:/u)
      assert.match(error.message, /finish_reason: length/u)
      return true
    },
  )
})

test('a custom question reaches the vision request', async t => {
  const original = process.env[KEY]
  process.env[KEY] = 'test-key'
  t.after(() => {
    if (original === undefined) delete process.env[KEY]
    else process.env[KEY] = original
  })

  const dir = await tempDir(t)
  const image = join(dir, 'picture.png')
  await writeFile(image, PNG_BYTES)

  const fetch = stubFetch(() => jsonResponse(completion('answered')))
  t.after(() => fetch.restore())

  const { tool } = boot()
  await run(tool, { path: image, question: 'how many rows are in the table?' })

  const body = JSON.parse(fetch.calls[0].init.body)
  const textPart = body.messages[0].content.find(part => part.type === 'text')
  assert.match(textPart.text, /how many rows are in the table\?/u)
})

test('a question is trimmed, and a blank one falls back to the default', async t => {
  const original = process.env[KEY]
  process.env[KEY] = 'test-key'
  t.after(() => {
    if (original === undefined) delete process.env[KEY]
    else process.env[KEY] = original
  })

  const dir = await tempDir(t)
  const image = join(dir, 'picture.png')
  await writeFile(image, PNG_BYTES)

  const fetch = stubFetch(() => jsonResponse(completion('ok')), { t })
  const { tool } = boot()

  const questionOf = call => JSON.parse(call.init.body).messages[0].content
    .find(part => part.type === 'text').text

  await run(tool, { path: image, question: '   spaced out   ' })
  assert.match(questionOf(fetch.calls[0]), /要求：spaced out\n/u, 'a question must be trimmed')

  await run(tool, { path: image, question: '   ' })
  // A blank question is not a question: the full default description is used.
  assert.match(questionOf(fetch.calls[1]), /请详细描述这张图片/u, 'a blank question must fall back to the default')
})

test('an already-aborted signal stops before any request', async t => {
  const original = process.env[KEY]
  process.env[KEY] = 'test-key'
  t.after(() => {
    if (original === undefined) delete process.env[KEY]
    else process.env[KEY] = original
  })

  const dir = await tempDir(t)
  const image = join(dir, 'picture.png')
  await writeFile(image, PNG_BYTES)

  const fetch = stubFetch(() => jsonResponse(completion('should not happen')))
  t.after(() => fetch.restore())

  const controller = new AbortController()
  controller.abort(new Error('cancelled by the user'))

  const { tool } = boot()
  // A configured key keeps the failure attributable to the abort: without one,
  // this would also pass when the abort guard was missing entirely.
  await assert.rejects(
    () => run(tool, { path: image }, { signal: controller.signal }),
    /cancelled by the user/u,
  )
  assert.equal(fetch.calls.length, 0, 'an aborted call must not reach the network')
})

// ─── behaviour the first round of tests left uncovered ───────────────────────
// Each case below was added after a mutation showed the behaviour could break
// while the suite stayed green.

/** A GIF87a/89a header, enough for the signature check. */
const GIF_BYTES = Buffer.from(`GIF89a${'x'.repeat(10)}`, 'latin1')

/** A RIFF/WEBP container header. */
const WEBP_BYTES = Buffer.concat([
  Buffer.from('RIFF', 'latin1'),
  Buffer.alloc(4),
  Buffer.from('WEBP', 'latin1'),
  Buffer.from('x'.repeat(4), 'latin1'),
])

test('identifies GIF and WEBP by signature', async t => {
  const original = process.env[KEY]
  process.env[KEY] = 'test-key'
  t.after(() => {
    if (original === undefined) delete process.env[KEY]
    else process.env[KEY] = original
  })

  const dir = await tempDir(t)
  // Neutral extensions: the signature must be the only thing that identifies
  // the type, so the extension fallback cannot mask a missing branch.
  const gif = join(dir, 'anim.bin')
  const webp = join(dir, 'still.bin')
  await writeFile(gif, GIF_BYTES)
  await writeFile(webp, WEBP_BYTES)

  const fetch = stubFetch(() => jsonResponse(completion('ok')), { t })
  const { tool } = boot()

  assert.equal((await run(tool, { path: gif })).mediaType, 'image/gif')
  assert.equal((await run(tool, { path: webp })).mediaType, 'image/webp')
  assert.equal(fetch.calls.length, 2)
})

test('the working directory wins over a deeper tree even when the deeper file is newer', async t => {
  const original = process.env[KEY]
  process.env[KEY] = 'test-key'
  t.after(() => {
    if (original === undefined) delete process.env[KEY]
    else process.env[KEY] = original
  })

  const dir = await tempDir(t)
  const shallow = join(dir, 'shallow.png')
  const deepDir = join(dir, 'a', 'b', 'c')
  await mkdir(deepDir, { recursive: true })
  const deep = join(deepDir, 'deep.png')
  await writeFile(shallow, PNG_BYTES)
  await writeFile(deep, PNG_BYTES)
  // Make the deep file strictly newer, so depth is the only reason to skip it.
  const now = new Date()
  await utimes(shallow, now, new Date(now.getTime() - 60_000))
  await utimes(deep, now, now)

  const fetch = stubFetch(() => jsonResponse(completion('shallow')), { t })
  const { tool } = boot({ cwd: dir })
  const value = await run(tool, {}, { cwd: dir })

  assert.equal(value.path, shallow)
})

test('below the shallow tier, depth still outranks mtime', async t => {
  const original = process.env[KEY]
  process.env[KEY] = 'test-key'
  t.after(() => {
    if (original === undefined) delete process.env[KEY]
    else process.env[KEY] = original
  })

  const dir = await tempDir(t)
  const shallowDir = join(dir, 'a', 'b')
  const deepDir = join(dir, 'x', 'y', 'z')
  await mkdir(shallowDir, { recursive: true })
  await mkdir(deepDir, { recursive: true })
  const shallower = join(shallowDir, 'two.png')
  const deeper = join(deepDir, 'three.png')
  await writeFile(shallower, PNG_BYTES)
  await writeFile(deeper, PNG_BYTES)
  // The deeper file is strictly newer, so only the depth rule can pick the
  // shallower one. No image exists in the shallow tier, so this is the first
  // tier where the two-pass form used to rank purely by mtime.
  await utimes(shallower, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'))
  await utimes(deeper, new Date('2026-06-01T00:00:00Z'), new Date('2026-06-01T00:00:00Z'))

  stubFetch(() => jsonResponse(completion('depth wins')), { t })
  const { tool } = boot({ cwd: dir })
  const value = await run(tool, {}, { cwd: dir })

  assert.equal(value.path, shallower, 'depth must outrank mtime below the shallow tier too')
})

test('a dependency directory is not searched for images', async t => {
  const original = process.env[KEY]
  process.env[KEY] = 'test-key'
  t.after(() => {
    if (original === undefined) delete process.env[KEY]
    else process.env[KEY] = original
  })

  const dir = await tempDir(t)
  const nested = join(dir, 'shots', 'vendor')
  await mkdir(nested, { recursive: true })
  await writeFile(join(nested, 'dep.png'), PNG_BYTES)

  stubFetch(() => jsonResponse(completion('should not happen')), { t })
  const { tool } = boot({ cwd: dir })

  await assert.rejects(
    () => run(tool, {}, { cwd: dir }),
    (error) => {
      assert.equal(error.name, 'ToolArgsError')
      assert.match(error.message, /no image file found under/u)
      return true
    },
  )
})

test('a dot directory is not searched for images', async t => {
  const original = process.env[KEY]
  process.env[KEY] = 'test-key'
  t.after(() => {
    if (original === undefined) delete process.env[KEY]
    else process.env[KEY] = original
  })

  const dir = await tempDir(t)
  const hidden = join(dir, '.shots')
  await mkdir(hidden)
  await writeFile(join(hidden, 'shot.png'), PNG_BYTES)

  stubFetch(() => jsonResponse(completion('should not happen')), { t })
  const { tool } = boot({ cwd: dir })

  // Hidden trees hold tool caches and editor state, not the picture the user
  // just saved, so the search must not reach into them.
  await assert.rejects(
    () => run(tool, {}, { cwd: dir }),
    (error) => {
      assert.equal(error.name, 'ToolArgsError')
      assert.match(error.message, /no image file found under/u)
      return true
    },
  )
})

test('two images with the same mtime resolve deterministically to the first seen', async t => {
  const original = process.env[KEY]
  process.env[KEY] = 'test-key'
  t.after(() => {
    if (original === undefined) delete process.env[KEY]
    else process.env[KEY] = original
  })

  const dir = await tempDir(t)
  const a = join(dir, 'a.png')
  const b = join(dir, 'b.png')
  await writeFile(a, PNG_BYTES)
  await writeFile(b, PNG_BYTES)
  // Identical mtime, so only the tie-break decides.
  const stamp = new Date('2026-01-01T00:00:00Z')
  await utimes(a, stamp, stamp)
  await utimes(b, stamp, stamp)

  stubFetch(() => jsonResponse(completion('tie')), { t })
  const { tool } = boot({ cwd: dir })
  const first = await run(tool, {}, { cwd: dir })
  const second = await run(tool, {}, { cwd: dir })

  // On a tie the walk keeps the first entry it meets, which is readdir order.
  // Pinning that makes a reversed tie-break (`>=` instead of `>`) observable;
  // an assertion that only demanded "stable across two calls" would not.
  assert.equal(first.path, a, 'a tie must keep the first entry seen')
  assert.equal(second.path, first.path, 'the same tree must resolve to the same image twice')
})

test('a provider route from the config surface overrides the fallback endpoint', async t => {
  const original = process.env[KEY]
  process.env[KEY] = 'test-key'
  t.after(() => {
    if (original === undefined) delete process.env[KEY]
    else process.env[KEY] = original
  })

  const dir = await tempDir(t)
  const image = join(dir, 'picture.png')
  await writeFile(image, PNG_BYTES)

  const fetch = stubFetch(() => jsonResponse(completion('routed')), { t })
  const { tool } = boot({
    services: {
      credentials: {
        // Only the route's own key exists, so ignoring the override fails.
        async resolve(ref) { return ref === ROUTE_KEY ? { value: 'route-key' } : undefined },
      },
      configEditor: {
        configuration() {
          return [{
            entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai' } },
            inherited: {},
            override: {
              providers: {
                'test-provider': { baseURL: 'https://editor.test/v9', apiKeyEnv: ROUTE_KEY },
              },
            },
          }]
        },
      },
    },
  })
  await run(tool, { path: image })

  assert.equal(fetch.calls[0].url, 'https://editor.test/v9/chat/completions')
  // The route also owns the credential reference, not just the endpoint.
  assert.equal(fetch.calls[0].init.headers.Authorization, 'Bearer route-key')
})

test('the provider route falls back when the config surface has no entry for the provider', async t => {
  const original = process.env[KEY]
  process.env[KEY] = 'test-key'
  t.after(() => {
    if (original === undefined) delete process.env[KEY]
    else process.env[KEY] = original
  })

  const dir = await tempDir(t)
  const image = join(dir, 'picture.png')
  await writeFile(image, PNG_BYTES)

  const fetch = stubFetch(() => jsonResponse(completion('fallback')), { t })
  const { tool } = boot({
    services: {
      configEditor: { configuration: () => [] },
    },
  })
  await run(tool, { path: image })

  assert.equal(fetch.calls[0].url, 'https://vision.test/v1/chat/completions')
})

test('the rendered result names the model, the file, its type and size', async t => {
  const original = process.env[KEY]
  process.env[KEY] = 'test-key'
  t.after(() => {
    if (original === undefined) delete process.env[KEY]
    else process.env[KEY] = original
  })

  const dir = await tempDir(t)
  const image = join(dir, 'picture.png')
  await writeFile(image, PNG_BYTES)

  stubFetch(() => jsonResponse(completion('a described thing')), { t })
  const { tool } = boot()
  const value = await run(tool, { path: image })

  const blocks = tool.output.render({ path: image }, value)
  assert.equal(blocks.length, 1)
  const text = blocks[0].text
  assert.match(text, /test-vision-model/u)
  assert.match(text, /test-provider/u)
  assert.match(text, new RegExp(image.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u'))
  assert.match(text, /image\/png/u)
  assert.match(text, new RegExp(`${String(PNG_BYTES.byteLength)} bytes`, 'u'))
  assert.match(text, /a described thing/u)
  // The renderer must label the text as the vision model's reading, not the picture.
  assert.match(text, /not the raw picture/u)
})

test('the model catalogue route answers with the configured models', async t => {
  const fake = createFakeContext({
    services: {
      llm: {
        listProviders: () => [{ id: 'test-provider', name: 'Test Provider' }],
        async listModels() {
          return [
            { id: 'vision-a', name: 'Vision A', inputModalities: ['text', 'image'] },
            { id: 'text-b', name: 'Text B', inputModalities: ['text'] },
          ]
        },
      },
    },
  })
  plugin.apply(fake.ctx, { ...BASE_CONFIG })

  const route = fake.routes[0]
  const response = await route.resource()
  const body = await response.json()

  assert.equal(body.default.provider, 'test-provider')
  assert.equal(body.default.model, 'test-vision-model')
  assert.equal(body.providers.length, 1)
  assert.equal(body.providers[0].id, 'test-provider')
  assert.deepEqual(body.providers[0].models.map(model => model.id), ['vision-a', 'text-b'])
  assert.equal(body.providers[0].models[0].vision, true)
  assert.equal(body.providers[0].models[1].vision, false)
})

test('an abort that arrives mid-flight cancels the request instead of waiting for the timeout', async t => {
  const original = process.env[KEY]
  process.env[KEY] = 'test-key'
  t.after(() => {
    if (original === undefined) delete process.env[KEY]
    else process.env[KEY] = original
  })

  const dir = await tempDir(t)
  const image = join(dir, 'picture.png')
  await writeFile(image, PNG_BYTES)

  // A stub that never answers on its own: only the abort can settle it.
  const fetch = stubFetch((_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
  }), { t })

  const controller = new AbortController()
  const { tool } = boot({ config: { requestTimeoutMs: 60_000 } })
  const pending = run(tool, { path: image }, { signal: controller.signal })
  setTimeout(() => controller.abort(new Error('cancelled mid-flight')), 30)

  const started = Date.now()
  await assert.rejects(pending, /cancelled mid-flight/u)
  const elapsed = Date.now() - started

  assert.ok(elapsed < 5000, `the abort must settle the call promptly, took ${elapsed} ms`)
  assert.equal(fetch.calls.length, 1)
})
