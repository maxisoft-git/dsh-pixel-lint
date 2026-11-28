/**
 * dsh-pixel-lint — Host half.
 *
 * A pixel-diff gate for "design vs implementation" screenshots:
 *
 *   GET  /api/pixel-lint/last?sid=<sessionId>  -> { dir, empty, result }
 *   GET  /api/pixel-lint/last?dir=<absolute>   -> same, for surfaces without a session
 *
 * The `pixel_validate` tool runs the comparison (optionally capturing the
 * implementation with headless Chrome first), `/pixels` repeats the last run
 * without a model turn, and the right-sidebar tab renders the same JSON.
 * Nothing leaves the machine.
 */
import { stat } from 'node:fs/promises'
import { isAbsolute, join, resolve, sep } from 'node:path'
import {
  PixelLintError,
  assertImageFile,
  assertInsideTree,
  captureShot,
  imageSize,
  resolveCaptureTarget,
  resolveIn,
  runValidator,
} from './lib/validator.mjs'
import { openPage } from './lib/cdp.mjs'
import { assertRectInside, cropPair, describeTarget, padRect, resolveRect, validateTarget } from './lib/target.mjs'
import {
  compactText,
  ensureStore,
  lastPath,
  readLast,
  readLastArgs,
  short,
  storeDir,
  writeLast,
  writeLastArgs,
} from './lib/report.mjs'

/** Stable Loader row id. */
export const name = 'pixel-lint'

/** The route needs the webserver; the command needs the command registry. */
export const inject = ['webServer', 'commands']

/** Route path shared with the Browser half. */
const ROUTE = '/api/pixel-lint/last'

/** Answers "is the live process running this code?" without restarting anything. */
const PLUGIN_VERSION = '0.2.0'

/** Profiles and their meaning, kept in one place for the tool and the command. */
const PROFILES = ['lenient', 'portable', 'strict', 'ultra']

/** Largest accepted request body; responses are built from a stored report. */
const MAX_BODY_BYTES = 0

/** IPv4 127/8 predicate. */
function isIPv4Loopback(value) {
  const parts = value.split('.')
  return parts.length === 4
    && parts[0] === '127'
    && parts.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255)
}

/** The route answers the local GUI only; an unknown peer is not local. */
function isLocalSocket(request) {
  const address = request.socket?.remoteAddress
  if (address === undefined || address === null || address === '') return false
  const normalized = address.toLowerCase()
  if (normalized === '::1') return true
  if (normalized.startsWith('::ffff:')) return isIPv4Loopback(normalized.slice('::ffff:'.length))
  return isIPv4Loopback(normalized)
}

/** Loopback names accepted in the Host header. */
function isLoopbackHostName(name) {
  const normalized = name.toLowerCase()
  if (normalized === 'localhost' || normalized === '::1' || normalized === '[::1]') return true
  return isIPv4Loopback(normalized)
}

/**
 * DSH answers exact plugin routes before its own `/api` browser-trust fence, so
 * the plugin enforces an equivalent one: a loopback peer, a Host header naming
 * this very port on a loopback name (which is what DNS rebinding breaks), no
 * cross-site fetch context, and a same-origin Origin on writes.
 */
function isTrustedRequest(request) {
  if (!isLocalSocket(request)) return false
  const host = request.headers.host
  if (typeof host !== 'string' || host === '') return false
  const match = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(host)
  if (match === null) return false
  if (!isLoopbackHostName(match[1])) return false
  const localPort = request.socket?.localPort
  if (typeof localPort === 'number' && String(localPort) !== match[2]) return false
  const site = request.headers['sec-fetch-site']
  if (typeof site === 'string' && (site === 'cross-site' || site === 'same-site')) return false
  const origin = request.headers.origin
  if ((request.method ?? 'GET').toUpperCase() !== 'GET' && typeof origin !== 'string') return false
  if (typeof origin === 'string') {
    try {
      if (new URL(origin).host !== host) return false
    } catch {
      return false
    }
  }
  return true
}

/** True when `candidate` is the root itself or below it. */
function isInside(root, candidate) {
  const base = resolve(root)
  const target = resolve(candidate)
  return target === base || target.startsWith(`${base}${sep}`)
}

/** Answer one JSON response. */
function sendJson(response, status, payload) {
  const body = `${JSON.stringify(payload)}\n`
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    vary: 'Origin',
  })
  response.end(body)
}

/** Absolute path or nothing. */
function absolutePath(value) {
  return typeof value === 'string' && isAbsolute(value) ? value : undefined
}

/** The directory the session works in; newest sessions may not have one yet. */
function sessionDirectory(ctx, agent) {
  try {
    const service = ctx.workingDirectory
    if (service !== undefined && typeof service.get === 'function') {
      const directory = service.get(agent?.session)
      if (typeof directory === 'string' && directory !== '') return directory
    }
  } catch {
    // Service absent or the session has no directory: fall back below.
  }
  const header = agent?.session?.header?.cwd
  if (typeof header === 'string' && header !== '') return header
  return process.cwd()
}

/** Resolve the session's directory from the live registry, then stored headers. */
async function directoryForSession(ctx, sid) {
  try {
    const sessions = ctx.get?.('sessions')
    if (sessions !== undefined && typeof sessions.list === 'function') {
      const live = [...sessions.list()].find(session => session?.id === sid)
      const directory = absolutePath(live?.header?.cwd)
      if (directory !== undefined) return directory
    }
  } catch {
    // Fall through to the stored headers.
  }
  try {
    const query = ctx.get?.('sessionQuery')
    if (query !== undefined && typeof query.listSessions === 'function') {
      const records = await query.listSessions()
      const record = records.find(entry => entry?.header?.id === sid)
      const directory = absolutePath(record?.header?.cwd)
      if (directory !== undefined) return directory
    }
  } catch {
    // Unknown session: the caller gets a 404 below.
  }
  return undefined
}

/** The directory a request asks about: `?sid=` first, `?dir=` second. */
async function resolveRequestDirectory(ctx, url) {
  const sid = url.searchParams.get('sid')
  const explicit = url.searchParams.get('dir')
  let dir
  if (typeof sid === 'string' && sid !== '') {
    dir = await directoryForSession(ctx, sid)
    if (dir === undefined) throw Object.assign(new Error(`session has no known directory: ${sid}`), { status: 404 })
  } else if (typeof explicit === 'string' && explicit !== '') {
    if (!isInside(process.cwd(), explicit)) {
      throw Object.assign(new Error('dir must stay inside the session workspace'), { status: 403 })
    }
    dir = explicit
  }
  if (typeof dir !== 'string' || dir === '') throw Object.assign(new Error('a session id or an absolute dir is required'), { status: 400 })
  const info = await stat(dir).catch(() => undefined)
  if (info === undefined || !info.isDirectory()) throw Object.assign(new Error(`directory does not exist: ${dir}`), { status: 404 })
  return dir
}

/** Route handler: the last result of one workspace. */
async function handleRoute(ctx, request, response) {
  if (!isTrustedRequest(request)) {
    sendJson(response, 403, { error: 'local same-origin requests only' })
    return
  }
  if ((request.method ?? 'GET') !== 'GET') {
    sendJson(response, 405, { error: 'method not allowed' })
    return
  }
  const url = new URL(request.url ?? ROUTE, 'http://localhost')
  try {
    const dir = await resolveRequestDirectory(ctx, url)
    const result = await readLast(dir)
    sendJson(response, 200, { dir, version: PLUGIN_VERSION, empty: result === undefined, result: result ?? null })
  } catch (error) {
    sendJson(response, typeof error?.status === 'number' ? error.status : 400, { error: String(error?.message ?? error) })
  }
}

/** Normalise one caller request into the arguments a run needs. */
function normalizeRun(dir, input) {
  const profile = typeof input?.profile === 'string' && input.profile !== '' ? input.profile : 'strict'
  if (!PROFILES.includes(profile)) {
    throw new PixelLintError(`неизвестный профиль: ${profile} (есть ${PROFILES.join(', ')})`, 'BAD_PROFILE')
  }
  const reference = resolveIn(dir, input?.reference)
  if (reference === undefined) throw new PixelLintError('нужен reference — путь к эталонному скриншоту', 'NO_REFERENCE')
  const implementation = resolveIn(dir, input?.implementation)
  const capture = input?.capture !== undefined && input.capture !== null ? input.capture : undefined
  if (implementation === undefined && capture === undefined) {
    throw new PixelLintError('нужен implementation (файл) или capture (url, width, height)', 'NO_IMPLEMENTATION')
  }
  return {
    profile,
    reference,
    implementation,
    capture,
    target: validateTarget(input?.target),
    fit: input?.fit === true,
    sections: resolveIn(dir, input?.sections),
    colors: resolveIn(dir, input?.colors),
    text: resolveIn(dir, input?.text),
    spacing: resolveIn(dir, input?.spacing),
  }
}

/**
 * Run one comparison and store its result. Shared by the tool and the command,
 * so both surfaces always agree on the numbers and on the report path.
 */
async function performRun(dir, args) {
  const store = storeDir(dir)
  const reportPath = join(store, 'report.json')

  const wantsMeasurement = args.target !== undefined
    && (args.target.selector !== undefined || args.target.text !== undefined)
  if (wantsMeasurement && args.capture === undefined) {
    throw new PixelLintError('target по selector/text требует capture.url — элемент негде измерять', 'TARGET_NEEDS_PAGE')
  }
  // Only http(s) and local HTML inside this workspace may be captured, and the
  // images the model names must be real image files.
  const captureUrl = args.capture === undefined
    ? undefined
    : (await resolveCaptureTarget(args.capture.url, dir)).url
  await assertImageFile(args.reference, 'reference')
  if (args.implementation !== undefined) await assertImageFile(args.implementation, 'implementation')
  for (const [label, file] of [['sections', args.sections], ['colors', args.colors], ['text', args.text], ['spacing', args.spacing]]) {
    if (file !== undefined) await assertInsideTree(dir, file, label)
  }
  await ensureStore(dir)

  let implementation = args.implementation
  let captureMeta
  let targetMeta
  let page

  if (wantsMeasurement) {
    page = await openPage({
      url: captureUrl,
      width: args.capture.width,
      height: args.capture.height,
      dpr: args.capture.dpr ?? 1,
    })
  }

  try {
    if (page !== undefined) {
      const resolved = await resolveRect({ target: args.target, page })
      const shot = await page.screenshotFullPage(join(store, 'implementation-full.png'))
      implementation = shot.out
      captureMeta = {
        url: captureUrl,
        width: args.capture.width,
        height: args.capture.height,
        dpr: args.capture.dpr ?? 1,
        size: shot.size,
      }
      targetMeta = { label: describeTarget(args.target), rect: resolved.rect, measured: true, element: resolved.element }
    } else {
      if (args.capture !== undefined && implementation === undefined) {
        const shot = await captureShot({
          url: args.capture.url,
          dir,
          width: args.capture.width,
          height: args.capture.height,
          dpr: args.capture.dpr ?? 1,
          out: join(store, 'implementation.png'),
        })
        implementation = shot.out
        captureMeta = { ...args.capture, size: shot.size, requested: shot.requested }
      }
      if (args.target !== undefined) {
        targetMeta = { label: describeTarget(args.target), rect: args.target.rect, measured: false }
      }
    }
  } finally {
    if (page !== undefined) await page.close().catch(() => {})
  }

  let compareReference = args.reference
  let compareImplementation = implementation
  let regionNote

  if (targetMeta !== undefined) {
    const implementationSize = await imageSize(implementation)
    const referenceSize = await imageSize(args.reference)
    const rect = padRect(targetMeta.rect, args.target.pad, {
      width: Math.min(implementationSize.width, referenceSize.width),
      height: Math.min(implementationSize.height, referenceSize.height),
    })
    assertRectInside(rect, referenceSize, 'эталон')
    assertRectInside(rect, implementationSize, 'снимок реализации')
    const crop = await cropPair({
      reference: args.reference,
      implementation,
      rect,
      outReference: join(store, 'target-reference.png'),
      outImplementation: join(store, 'target-implementation.png'),
    })
    compareReference = crop.reference
    compareImplementation = crop.implementation
    targetMeta = { ...targetMeta, rect, padded: args.target.pad > 0 ? args.target.pad : 0 }
    regionNote = `сравнивается только ${targetMeta.label} — ${rect.width}×${rect.height} в (${rect.x}, ${rect.y})`
  }

  const { report, note } = await runValidator({
    reference: compareReference,
    implementation: compareImplementation,
    profile: args.profile,
    fit: targetMeta === undefined && args.fit,
    sections: args.sections,
    colors: args.colors,
    text: args.text,
    spacing: args.spacing,
    output: reportPath,
    workDir: dir,
  })

  const payload = {
    at: new Date().toISOString(),
    profile: args.profile,
    reference: short(args.reference),
    implementation: short(implementation),
    capture: captureMeta ?? null,
    target: targetMeta ?? null,
    note: [regionNote, note].filter(value => value !== undefined && value !== '').join('; ') || null,
    reportPath: short(reportPath),
    report,
  }
  await writeLast(dir, payload)
  await writeLastArgs(dir, {
    reference: args.reference,
    implementation: implementation === join(store, 'implementation.png') ? undefined : implementation,
    capture: captureMeta === undefined ? undefined : { url: captureMeta.url, width: captureMeta.width, height: captureMeta.height, dpr: captureMeta.dpr ?? 1 },
    target: args.target,
    profile: args.profile,
    fit: args.fit,
    sections: args.sections,
    colors: args.colors,
    text: args.text,
    spacing: args.spacing,
  })

  return { payload, report, note: payload.note ?? undefined, reportPath, implementation }
}

/**
 * The model-facing tool: compare a reference screenshot with an implementation.
 * @param ctx - Host context used to resolve the session directory.
 * @returns a registry-ready tool definition.
 */
export function createPixelValidateTool(ctx) {
  return {
    name: 'pixel_validate',
    description:
      'Compare a reference screenshot with the implementation and return a numeric verdict (per-pixel difference, per-section, colour ΔE, text and spacing drift) against a strictness profile. ' +
      'Give either implementation (an existing screenshot) or capture (URL plus viewport) to take one first. ' +
      'The result is stored in .dsh/pixel-lint/ and shown in the «Пиксели» tab of the right sidebar.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        reference: {
          type: 'string',
          description: 'Path to the reference screenshot (design export), relative to the workspace directory or absolute',
        },
        implementation: {
          type: 'string',
          description: 'Path to the implementation screenshot. Omit when capture is used',
        },
        capture: {
          type: 'object',
          additionalProperties: false,
          description: 'Take the implementation screenshot first with headless Chrome at device pixel ratio 1',
          properties: {
            url: { type: 'string', description: 'http(s) URL, or a local .html file inside the workspace' },
            width: { type: 'integer', description: 'Viewport width in CSS pixels — the reference size' },
            height: { type: 'integer', description: 'Viewport height in CSS pixels' },
            dpr: { type: 'integer', description: 'Device pixel ratio; 1 keeps pixels comparable. Default 1' },
          },
          required: ['url', 'width', 'height'],
        },
        profile: {
          type: 'string',
          enum: PROFILES,
          description: 'strict (default, same renderer): 0.8 % global, 0.5 % per section, 1 px, ΔE 1.5. portable (different renderers): 1.5 %, 1.0 %, 2 px, ΔE 2.5. lenient: 3.5 %, 2.5 %, 3 px, ΔE 4. ultra: 0.4 %, 0.25 %, 0.5 px, ΔE 1.0',
        },
        target: {
          type: 'object',
          additionalProperties: false,
          description: 'Compare only one part of the page. Use this when a request names something specific («сравни карточку», «только заголовок»). Selector and text are measured inside the live page, and the same box is cut out of both images, so the numbers describe that region alone. Requires capture for selector/text; rect also works with a plain implementation image. Only one of selector, text, rect',
          properties: {
            selector: { type: 'string', description: 'CSS selector of the element whose box is compared, e.g. ".card" or "#hero"' },
            text: { type: 'string', description: 'Visible text of the element whose box is compared; the smallest matching element wins' },
            rect: {
              type: 'object',
              additionalProperties: false,
              description: 'Explicit region in document pixels, e.g. from a DevTools measurement',
              properties: {
                x: { type: 'integer' },
                y: { type: 'integer' },
                width: { type: 'integer' },
                height: { type: 'integer' },
              },
              required: ['x', 'y', 'width', 'height'],
            },
            pad: { type: 'integer', description: 'Grow the box by this many pixels on every side (clamped to the images). Default 0' },
          },
        },
        fit: {
          type: 'boolean',
          description: 'Align differing image sizes to the reference frame before comparing: smaller is padded (the gap counts as difference), larger is cropped and the uncropped part is then not measured. Default false, which refuses mismatched sizes',
        },
        sections: {
          type: 'string',
          description: 'JSON file of regions measured separately: [{ "id": "header", "x":0, "y":0, "width":390, "height":88 }]',
        },
        colors: {
          type: 'string',
          description: 'JSON file of colour sample points: [{ "id": "text_primary", "x":40, "y":72 }]',
        },
        text: {
          type: 'string',
          description: 'JSON file of text baselines you measured yourself: [{ "id": "title", "reference":214, "implementation":216 }]',
        },
        spacing: {
          type: 'string',
          description: 'JSON file of spacing you measured yourself: [{ "id": "header_to_card", "reference":24, "implementation":26 }]',
        },
      },
      required: ['reference'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { text: { type: 'string' }, ok: { type: 'boolean' }, pass: { type: 'boolean' }, reportPath: { type: 'string' } },
        required: ['text'],
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      const dir = sessionDirectory(ctx, exec?.agent)
      try {
        const normalised = normalizeRun(dir, args)
        const { report, note, reportPath, implementation } = await performRun(dir, normalised)
        return {
          text: compactText({ report, note, reportPath: short(reportPath), implementationLabel: short(implementation) }),
          ok: true,
          pass: report?.pass === true,
          reportPath: short(reportPath),
        }
      } catch (error) {
        const message = error instanceof PixelLintError ? error.message : String(error?.message ?? error)
        return { text: `pixel_validate: ${message}`, ok: false, pass: false }
      }
    },
  }
}

/** Parse `/pixels` arguments: two paths and an optional profile, or nothing. */
function parseCommandInput(rawInput) {
  const tokens = String(rawInput ?? '').trim().split(/\s+/).filter(Boolean)
  const result = {}
  for (const token of tokens) {
    if (PROFILES.includes(token)) result.profile = token
    else if (result.reference === undefined) result.reference = token
    else if (result.implementation === undefined) result.implementation = token
  }
  return result
}

/**
 * Mount the route, the tool, and `/pixels`; unloading the plugin removes them.
 * @param ctx - Host context.
 */
export function apply(ctx) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE,
    handler: (request, response) => {
      Promise.resolve(handleRoute(ctx, request, response)).catch(error => {
        ctx.logger?.warn?.(`pixel-lint: route failed: ${String(error?.stack ?? error)}`)
        if (!response.headersSent) sendJson(response, 500, { error: 'internal' })
      })
    },
  }), 'pixel-lint: /api/pixel-lint/last route')

  ctx.inject(['tools'], toolCtx => {
    toolCtx.tools.register(createPixelValidateTool(toolCtx))
  })

  ctx.commands.register({
    name: 'pixels',
    description: 'Compare design and implementation screenshots (repeat of the last run, or /pixels <ref> <impl> [profile])',
    input: { hint: '[ref.png impl.png] [strict|portable|lenient|ultra]' },
    handler: async invocation => {
      const dir = sessionDirectory(ctx, invocation.agent)
      try {
        const parsed = parseCommandInput(invocation.rawInput)
        const args = parsed.reference === undefined
          ? await readLastArgs(dir)
          : normalizeRun(dir, parsed)
        if (args === undefined) {
          return {
            kind: 'error',
            text: 'Ещё нечего повторять. Запусти tool pixel_validate или: /pixels ref.png impl.png [strict]',
          }
        }
        const { report, note, reportPath, implementation } = await performRun(dir, normalizeRun(dir, args))
        return {
          kind: 'success',
          text: compactText({ report, note, reportPath: short(reportPath), implementationLabel: short(implementation) }),
        }
      } catch (error) {
        const message = error instanceof PixelLintError ? error.message : String(error?.message ?? error)
        return { kind: 'error', text: `pixels: ${message}` }
      }
    },
  })
}

/** Report file of one workspace, exported for the smoke script. */
export { lastPath, resolve }
