/**
 * dsh-image: let a text-only Session model see pictures.
 *
 * Two halves cooperate:
 * - `describe_image` (this file) reads one local image with the configured
 *   vision model and returns that model's reading as text, so the Session
 *   model never needs image input itself.
 * - the browser half turns dropped or pasted images into verbatim file
 *   attachments, whose read-only path reaches the Session as text.
 *
 * The vision model is chosen in Settings from the models the running profile
 * already configures; its provider route (base URL and credential reference)
 * comes from that provider's own configuration, so no second key setup exists.
 *
 * @module dsh-image
 */

import { readFile, readdir, stat } from 'node:fs/promises'
import { extname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import z from '@deepseek-ai/schemastery'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'

export const name = 'image'
export const inject = ['tools', 'workingDirectory']

/** Provider route used when the selected provider declares no route of its own. */
const FALLBACK_BASE_URL = 'https://token.sensenova.cn/v1'
const FALLBACK_API_KEY_ENV = 'SENSENOVA_API_KEY'
const DEFAULT_PROVIDER = 'sensenova'
const DEFAULT_MODEL = 'sensenova-6.8-flash'
const DEFAULT_TIMEOUT_MS = 120_000
const DEFAULT_MAX_IMAGE_MB = 10
/** How deep the "newest image" search walks once the shallow pass found nothing. */
const SEARCH_DEPTH = 4
const SKIP_DIRECTORIES = new Set([
  'node_modules', '.git', '.cache', 'dist', 'build', '.next', 'target', 'venv', '.venv', '__pycache__',
  'pylibs', 'site-packages', 'vendor', 'third_party', 'tmp', 'temp', 'env', '.tox',
])

const MEDIA_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

const DEFAULT_QUESTION = '请详细描述这张图片：主体、场景、风格、颜色、构图，以及图片中出现的全部文字、表格、代码或界面元素。'

/** Live plugin configuration; the two vision fields are written by the settings page. */
export const Config = z.object({
  visionProvider: z.string().default(DEFAULT_PROVIDER).volatile(),
  visionModel: z.string().default(DEFAULT_MODEL).volatile(),
  requestTimeoutMs: z.number().step(1).min(1000).default(DEFAULT_TIMEOUT_MS),
  maxImageMb: z.number().step(1).min(1).max(20).default(DEFAULT_MAX_IMAGE_MB),
  baseURL: z.string().default(FALLBACK_BASE_URL),
  apiKeyEnv: z.string().default(FALLBACK_API_KEY_ENV),
})

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    model: { type: 'string', required: true },
    provider: { type: 'string', required: true },
    path: { type: 'string', required: true },
    bytes: { type: 'integer', required: true },
    mediaType: { type: 'string', required: true },
    description: { type: 'string', required: true },
  },
}

/** Read one Config field: a volatile field is a live accessor, a plain field is the value itself. */
function liveValue(config, key) {
  const field = config?.[key]
  return field !== null && typeof field === 'object' && typeof field.get === 'function' ? field.get() : field
}

/** A non-empty trimmed string, or the fallback for anything else. */
function textOf(value, fallback) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
}

/** Resolve one credential reference from the DSH credential store, then the launch environment. */
async function resolveKeyRef(ctx, ref) {
  const credentials = ctx.get('credentials')
  if (credentials !== undefined) {
    const hit = await credentials.resolve(ref)
    if (hit !== undefined && typeof hit.value === 'string' && hit.value.trim() !== '') return hit.value.trim()
  }
  const fromEnvironment = process.env[ref]
  if (typeof fromEnvironment === 'string' && fromEnvironment.trim() !== '') return fromEnvironment.trim()
  return undefined
}

/** The key for one route, or the message naming what is missing. */
async function resolveApiKey(ctx, ref, model) {
  const key = await resolveKeyRef(ctx, ref)
  if (key !== undefined) return key
  throw new Error(
    `describe_image: no API key for model "${model}"; `
    + `configure ${ref} in the DSH credential store or the environment`,
  )
}

/**
 * The OpenAI-compatible route one provider is configured with.
 *
 * The provider's own pi-ai entry owns its base URL and credential reference;
 * the plugin's configured fallback applies when the provider is not a pi-ai
 * route (for example the built-in DeepSeek provider) or the config surface is
 * unavailable.
 */
function providerRoute(ctx, provider, fallback) {
  const editor = ctx.get('configEditor')
  let row
  try {
    row = editor?.configuration().find(entry => entry.entry.options.name === '@deepseek-ai/dsh-llm-pi-ai')
  } catch (_failure) {
    row = undefined
  }
  const inherited = row?.inherited ?? {}
  const override = row?.override ?? {}
  const providers = {
    ...(inherited.providers ?? {}),
    ...(override.providers ?? {}),
  }
  const entry = providers[provider]
  if (entry === undefined || typeof entry !== 'object') return fallback
  return {
    baseURL: textOf(entry.baseURL, fallback.baseURL),
    apiKeyEnv: textOf(entry.apiKeyEnv, fallback.apiKeyEnv),
    api: textOf(entry.api, 'openai-completions'),
  }
}

/** Identify a raster image by file signature, falling back to the declared extension. */
function mediaTypeOf(bytes, path) {
  if (bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 6) {
    const head = bytes.subarray(0, 6).toString('latin1')
    if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif'
  }
  if (bytes.length >= 12
    && bytes.subarray(0, 4).toString('latin1') === 'RIFF'
    && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp'
  return MEDIA_TYPES[extname(path).toLowerCase()]
}

/** The session working directory, or the process default when the session is unavailable. */
function workingDirectoryOf(ctx, exec) {
  const session = exec.agent?.session
  if (session !== undefined) {
    try { return ctx.workingDirectory.get(session) } catch (_failure) { /* fall through */ }
  }
  return ctx.workingDirectory.defaultDirectory
}

/** Resolve a model-supplied path, accepting `file://` URLs and `~`. */
function absolutePathOf(input, cwd) {
  let path = input
  if (/^file:\/\//iu.test(path)) path = fileURLToPath(path)
  if (path === '~') path = process.env.HOME ?? path
  else if (path.startsWith('~/')) path = join(process.env.HOME ?? '~', path.slice(2))
  return isAbsolute(path) ? path : resolve(cwd, path)
}

/** The depth tier a search stops descending past once it holds any image. */
const SHALLOW_DEPTH = 1

/**
 * Newest image file under `root`, at most `maxDepth` levels down, or undefined.
 *
 * The walk keeps a depth tier next to the best hit: depth 0 is `root` itself and
 * depth 1 is its first level. Depth outranks mtime by design, so an image in the
 * shallow tier beats every deeper one whatever its mtime: a dependency checkout
 * must never outrank the picture the user just put in the workspace. Below the
 * shallow tier the same rule holds, which is a deliberate change from the
 * two-pass form that ranked deeper files by mtime alone. Once the shallow tier
 * holds an image the walk stops reading entries and enters no further directory.
 * Within one tier the newest mtime wins and a tie keeps the first entry seen.
 */
async function newestWithin(root, maxDepth, signal) {
  let best
  const walk = async (directory, depth) => {
    if (depth > maxDepth || signal.aborted) return
    let entries
    try { entries = await readdir(directory, { withFileTypes: true }) } catch (_failure) { return }
    for (const entry of entries) {
      if (signal.aborted) return
      if (best !== undefined && best.depth <= SHALLOW_DEPTH) return
      const full = join(directory, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRECTORIES.has(entry.name) || entry.name.startsWith('.')) continue
        await walk(full, depth + 1)
        continue
      }
      if (!entry.isFile() || MEDIA_TYPES[extname(entry.name).toLowerCase()] === undefined) continue
      const info = await stat(full).catch(() => undefined)
      if (info === undefined) continue
      if (best === undefined
        || depth < best.depth
        || (depth === best.depth && info.mtimeMs > best.mtimeMs)) {
        best = { path: full, mtimeMs: info.mtimeMs, depth }
      }
    }
  }
  await walk(root, 0)
  return best?.path
}

/**
 * Newest image file under `root`. The working directory itself and its first
 * level win over deeper trees, so a dependency checkout never outranks the
 * picture the user just put in the workspace.
 */
async function findNewestImage(root, signal) {
  return newestWithin(root, SEARCH_DEPTH, signal)
}

/** Model ids one route lists, or an empty list when its key or endpoint is unavailable. */
async function listRouteModels(llm, provider) {
  try {
    const models = await llm.listModels(provider)
    return models.map(model => ({
      id: model.id,
      name: model.name,
      vision: model.inputModalities?.includes('image') === true,
    }))
  } catch (_failure) {
    return []
  }
}

/** The configured models the settings page offers, grouped by provider. */
async function visionCatalogue(ctx, config) {
  const defaults = {
    provider: textOf(liveValue(config, 'visionProvider'), DEFAULT_PROVIDER),
    model: textOf(liveValue(config, 'visionModel'), DEFAULT_MODEL),
  }
  const llm = ctx.get('llm')
  if (llm === undefined) return { providers: [], default: defaults }
  const providers = []
  for (const info of llm.listProviders()) {
    const models = await listRouteModels(llm, info.id)
    if (models.length === 0) continue
    providers.push({ id: info.id, name: info.name, models })
  }
  return { providers, default: defaults }
}

/** Model ids this key can reach, for a failure message that names the way out. */
async function listModels(baseURL, apiKey, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, 15_000))
  try {
    const response = await fetch(`${baseURL.replace(/\/+$/u, '')}/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: controller.signal,
    })
    if (!response.ok) return []
    const payload = await response.json().catch(() => undefined)
    const rows = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : []
    return rows
      .map(row => (typeof row?.id === 'string' ? row.id : undefined))
      .filter(id => typeof id === 'string')
      .slice(0, 40)
  } catch (_failure) {
    return []
  } finally {
    clearTimeout(timer)
  }
}

/** Ask one vision model what one image contains. */
async function requestVision({ baseURL, apiKey, model, imageUrl, question, signal, timeoutMs }) {
  const instruction = [
    '你是图像阅读助手。请按要求观察这张图片并回答。',
    `要求：${question}`,
    '有文字时逐字转写（保留原文与排版顺序）；有表格或数据时按行列整理；有界面元素时说明位置与含义。',
    '看不清的地方直接说明，不要编造图片里没有的内容。',
  ].join('\n')
  const controller = new AbortController()
  const timer = setTimeout(
    () => controller.abort(new Error(`vision request timed out after ${timeoutMs} ms`)),
    timeoutMs,
  )
  const forwardAbort = () => controller.abort(signal.reason)
  signal.addEventListener('abort', forwardAbort, { once: true })
  try {
    const response = await fetch(`${baseURL.replace(/\/+$/u, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: instruction },
            { type: 'image_url', image_url: { url: imageUrl } },
          ],
        }],
        max_tokens: 3000,
      }),
      signal: controller.signal,
    })
    const raw = await response.text()
    let payload
    try { payload = raw === '' ? undefined : JSON.parse(raw) } catch (_failure) { payload = undefined }
    if (!response.ok) {
      const detail = payload?.error?.message ?? payload?.message ?? raw.slice(0, 300)
      const available = response.status === 404 || response.status === 400
        ? await listModels(baseURL, apiKey, timeoutMs)
        : []
      throw new Error(
        `describe_image: vision request failed (HTTP ${response.status}) for model "${model}" at ${baseURL}: ${detail}`
        + (available.length > 0
          ? `\nModels this key can reach: ${available.join(', ')}. `
            + 'Pick another model in Settings → Image reading.'
          : ''),
      )
    }
    const choice = payload?.choices?.[0]
    const content = choice?.message?.content
    const text = Array.isArray(content)
      ? content.map(part => (typeof part === 'string' ? part : part?.text ?? '')).join('')
      : typeof content === 'string' ? content : ''
    if (text.trim() === '') {
      // A reasoning model can spend the whole budget before writing an answer;
      // name what actually came back instead of reporting a bare empty reply.
      const finish = choice?.finish_reason ?? 'unknown'
      const reasoning = typeof choice?.message?.reasoning_content === 'string'
        ? choice.message.reasoning_content.trim()
        : ''
      throw new Error(
        `describe_image: the vision model "${model}" returned no answer (finish_reason: ${finish}`
        + `${reasoning === '' ? '' : `, ${reasoning.length} characters of reasoning`}). `
        + `Raw body: ${raw.slice(0, 300)}`,
      )
    }
    return text.trim()
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', forwardAbort)
  }
}

/** Model-facing rendering: the answer plus the file it describes. */
function renderResult(_args, value) {
  return [{
    type: 'text',
    text: [
      `Vision model ${value.model} (${value.provider}) read ${value.path} (${value.mediaType}, ${value.bytes} bytes).`,
      'This is the vision model\'s reading of the image, not the raw picture:',
      '',
      value.description,
    ].join('\n'),
  }]
}

export function apply(ctx, config) {
  const fallback = {
    baseURL: textOf(config.baseURL, FALLBACK_BASE_URL),
    apiKeyEnv: textOf(config.apiKeyEnv, FALLBACK_API_KEY_ENV),
  }
  const requestTimeoutMs = Number(config.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS)
  const maxImageBytes = Number(config.maxImageMb ?? DEFAULT_MAX_IMAGE_MB) * 1024 * 1024

  ctx.inject(['systemPrompt'], (promptCtx) => {
    promptCtx.effect(() => promptCtx.systemPrompt.section({
      name: 'image:policy',
      order: 710,
      text: 'When the user refers to a picture that is a local file — a workspace path, a file the chat received, '
        + 'or "the image I just sent" — and the session model cannot accept image input, call `describe_image` '
        + 'with that path (or without a path to pick the newest image in the working directory). '
        + 'Report what it returns instead of guessing from the file name.',
    }))
  })

  // The settings page reads the configured models from this read-only route.
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: '/dsh-image/models',
      auth: 'anonymous',
      resource: async () => {
        try {
          return new Response(JSON.stringify(await visionCatalogue(ctx, config)), {
            headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
          })
        } catch (error) {
          return new Response(JSON.stringify({
            providers: [],
            default: {},
            error: error instanceof Error ? error.message : String(error),
          }), {
            status: 200,
            headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
          })
        }
      },
    }), 'dsh-image: vision model catalogue route')
  })

  ctx.tools.register(defineTool({
    name: 'describe_image',
    description:
      'Read one local image file with the configured vision model and return its contents as text. '
      + 'Use this whenever the user points at a picture (a path, a workspace file, or an image the chat just '
      + 'received) and the session model cannot accept image input directly, or when the user asks what an '
      + 'image shows, asks you to read text out of a screenshot, or to compare a picture with something. '
      + 'It sends the file to the vision model chosen in Settings → Image reading (sensenova-6.8-flash by '
      + 'default) and returns that model\'s reading: subjects, layout, colors, and any transcribed text, '
      + 'tables, code, or UI elements. It returns text only, so it works on text-only models. '
      + 'Omit `path` to use the newest image under the session working directory.',
    parameters: {
      path: {
        type: 'string',
        description: 'Image file path: absolute, relative to the session working directory, or a file:// URL. '
          + 'A directory picks its newest image. Omit to pick the newest image in the working directory '
          + '(its own level and the first level below win over deeper trees).',
      },
      question: {
        type: 'string',
        description: 'What to ask about the image. Defaults to a full description including transcribed text.',
      },
    },
    output: {
      schema: OUTPUT_SCHEMA,
      render: renderResult,
    },
    timeoutMs: 180_000,
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const cwd = workingDirectoryOf(ctx, exec)
      const question = typeof args.question === 'string' && args.question.trim() !== ''
        ? args.question.trim()
        : DEFAULT_QUESTION
      const requested = typeof args.path === 'string' ? args.path.trim() : ''
      let path
      if (requested === '') {
        const newest = await findNewestImage(cwd, exec.signal)
        if (newest === undefined) {
          throw new ToolArgsError([
            `no image file found under ${cwd} (searched ${SEARCH_DEPTH} levels); `
            + 'pass an explicit `path`, or save the image into the working directory first',
          ])
        }
        path = newest
      } else {
        path = absolutePathOf(requested, cwd)
        const info = await stat(path).catch(() => undefined)
        if (info === undefined) throw new ToolArgsError([`cannot read image ${path}: no such file`])
        if (info.isDirectory()) {
          const newest = await findNewestImage(path, exec.signal)
          if (newest === undefined) throw new ToolArgsError([`no image file found under ${path}`])
          path = newest
        }
      }

      const bytes = await readFile(path)
      if (bytes.byteLength === 0) throw new ToolArgsError([`cannot read image ${path}: the file is empty`])
      if (bytes.byteLength > maxImageBytes) {
        throw new ToolArgsError([
          `image ${path} is ${(bytes.byteLength / 1024 / 1024).toFixed(1)} MB, `
          + `over the ${(maxImageBytes / 1024 / 1024).toFixed(0)} MB limit; compress it or raise maxImageMb`,
        ])
      }
      const mediaType = mediaTypeOf(bytes, path)
      if (mediaType === undefined) {
        throw new ToolArgsError([`unsupported image type for ${path}; use png, jpeg, webp, or gif`])
      }

      const provider = textOf(liveValue(config, 'visionProvider'), DEFAULT_PROVIDER)
      const model = textOf(liveValue(config, 'visionModel'), DEFAULT_MODEL)
      const route = providerRoute(ctx, provider, fallback)
      const apiKey = await resolveApiKey(ctx, route.apiKeyEnv, model)
      const description = await requestVision({
        baseURL: route.baseURL,
        apiKey,
        model,
        imageUrl: `data:${mediaType};base64,${bytes.toString('base64')}`,
        question,
        signal: exec.signal,
        timeoutMs: requestTimeoutMs,
      })
      return { model, provider, path, bytes: bytes.byteLength, mediaType, description }
    },
  }))
}
