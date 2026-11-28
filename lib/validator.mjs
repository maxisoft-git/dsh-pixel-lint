/**
 * Runs the pixel validator and the headless Chrome capture.
 *
 * The numeric comparison itself is the `pixel-validator` install
 * (~/.local/share/pixel-validator by default), not a copy shipped inside this
 * package: those scripts come from jasny/perfect-agent, which carries no
 * license, so they are never vendored into a distributable bundle. Point
 * PIXEL_VALIDATOR_HOME elsewhere to use a different install.
 */
import { execFile } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises'
import { constants as FS } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { dirname, extname, isAbsolute, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

/** Wall-clock budget for one validator run (ImageMagick on big screenshots). */
const RUN_TIMEOUT_MS = 180_000

/** Wall-clock budget for one Chrome capture. */
const CAPTURE_TIMEOUT_MS = 60_000

/** Chrome binaries tried when the caller names none. */
const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
]

/** A failure the tool should report as a one-line cause, not a stack. */
export class PixelLintError extends Error {
  constructor(message, code) {
    super(message)
    this.name = 'PixelLintError'
    this.code = code
  }
}

/** Promisified execFile with a hard timeout and a bounded buffer. */
function run(file, args, options = {}) {
  return new Promise((resolveRun, reject) => {
    execFile(file, args, {
      timeout: options.timeout ?? RUN_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      cwd: options.cwd,
      env: process.env,
    }, (error, stdout, stderr) => {
      resolveRun({ error, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
    // execFile never rejects here; the callback carries the failure.
    void reject
  })
}

/** Directory holding validate-visual.sh and summarize-validation.sh. */
export function validatorHome() {
  const fromEnv = process.env.PIXEL_VALIDATOR_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return resolve(fromEnv.trim())
  return join(homedir(), '.local', 'share', 'pixel-validator')
}

/** Absolute paths of the two scripts. */
export function validatorScripts(home = validatorHome()) {
  return {
    home,
    validate: join(home, 'validate-visual.sh'),
    summarize: join(home, 'summarize-validation.sh'),
  }
}

/** Resolve a caller-supplied path against the workspace directory. */
export function resolveIn(dir, value) {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const trimmed = value.trim()
  return isAbsolute(trimmed) ? trimmed : resolve(dir, trimmed)
}

/** Fail early with an actionable message when the toolchain is incomplete. */
export async function assertToolchain() {
  const scripts = validatorScripts()
  try {
    await access(scripts.validate, FS.X_OK)
  } catch {
    throw new PixelLintError(
      `валидатор не найден: ${scripts.validate}. Установи его (brew install imagemagick + скрипты pixel-validator) или задай PIXEL_VALIDATOR_HOME`,
      'NO_VALIDATOR',
    )
  }
  const magick = await run('magick', ['-version'], { timeout: 15_000 })
  if (magick.error !== null && magick.error !== undefined) {
    throw new PixelLintError('ImageMagick не найден: brew install imagemagick', 'NO_IMAGEMAGICK')
  }
  return scripts
}

/** Pixel size of a PNG/JPEG via ImageMagick. */
export async function imageSize(file) {
  const out = await run('magick', ['identify', '-format', '%w %h', file], { timeout: 30_000 })
  if (out.error !== null && out.error !== undefined) {
    throw new PixelLintError(`не читается картинка: ${file}`, 'BAD_IMAGE')
  }
  const [width, height] = out.stdout.trim().split(/\s+/).map(Number)
  if (!Number.isFinite(width) || !Number.isFinite(height)) {
    throw new PixelLintError(`не читается размер картинки: ${file}`, 'BAD_IMAGE')
  }
  return { width, height }
}

/**
 * Pad (smaller) or crop from the top-left (larger) so both images share a frame.
 * Returns a note explaining what happened, because cropping stops measuring the
 * part that fell outside the reference frame.
 */
export async function alignToReference(reference, implementation, out) {
  const ref = await imageSize(reference)
  const imp = await imageSize(implementation)
  if (ref.width === imp.width && ref.height === imp.height) return { file: implementation, note: undefined }
  await mkdir(dirname(out), { recursive: true })
  const result = await run('magick', [
    implementation, '-background', 'white', '-gravity', 'northwest',
    '-extent', `${ref.width}x${ref.height}`, out,
  ])
  if (result.error !== null && result.error !== undefined) {
    throw new PixelLintError(`не удалось выровнять размеры: ${String(result.stderr || result.error.message).trim()}`, 'ALIGN_FAILED')
  }
  const note = imp.width > ref.width || imp.height > ref.height
    ? `реализация ${imp.width}x${imp.height} обрезана до ${ref.width}x${ref.height}: содержимое за кадром эталона НЕ измеряется`
    : `реализация ${imp.width}x${imp.height} дополнена до ${ref.width}x${ref.height}: недостающая область считается диффом`
  return { file: out, note }
}

/** Largest accepted value of a check-file path; the files are read by jq later. */
function checkArgs(label, file) {
  return file === undefined ? [] : [label, file]
}

/**
 * Run validate-visual.sh and parse its JSON report.
 * @returns {{report: object, note?: string, stdout: string, stderr: string}}
 */
export async function runValidator({
  reference,
  implementation,
  profile = 'strict',
  fit = false,
  sections,
  colors,
  text,
  spacing,
  output,
  workDir,
}) {
  const scripts = await assertToolchain()
  await verifyValidatorIntegrity(scripts)
  await mkdir(dirname(output), { recursive: true })

  let implFile = implementation
  let note
  if (fit) {
    const aligned = await alignToReference(reference, implementation, `${output}.aligned.png`)
    implFile = aligned.file
    note = aligned.note
  }

  const args = [
    scripts.validate,
    '--reference', reference,
    '--implementation', implFile,
    '--profile', profile,
    '--output', output,
    ...checkArgs('--sections', sections),
    ...checkArgs('--color-checks', colors),
    ...checkArgs('--text-checks', text),
    ...checkArgs('--spacing-checks', spacing),
  ]
  const result = await run('/bin/bash', args, { cwd: workDir })
  if (result.error !== null && result.error !== undefined) {
    const detail = (result.stderr || result.stdout || result.error.message).trim().split('\n').slice(0, 4).join(' · ')
    throw new PixelLintError(`валидатор не отработал: ${detail || result.error.message}`, 'VALIDATOR_FAILED')
  }
  let report
  try {
    report = JSON.parse(await readFile(output, 'utf8'))
  } catch (error) {
    throw new PixelLintError(`валидатор не записал отчёт: ${String(error?.message ?? error)}`, 'NO_REPORT')
  }
  return { report, note, stdout: result.stdout, stderr: result.stderr }
}

/**
 * First Chrome/Chromium that exists. The binary is never taken from the model:
 * `DSH_PIXEL_LINT_CHROME` (an environment variable the user sets) wins, then the
 * known system locations.
 */
export async function pickChrome() {
  const fromEnv = process.env.DSH_PIXEL_LINT_CHROME
  const candidates = typeof fromEnv === 'string' && fromEnv.trim() !== ''
    ? [resolve(fromEnv.trim()), ...CHROME_CANDIDATES]
    : CHROME_CANDIDATES
  for (const candidate of candidates) {
    try {
      await access(candidate, FS.X_OK)
      return candidate
    } catch {
      // Try the next candidate.
    }
  }
  throw new PixelLintError('Chrome/Chromium не найден: установи Google Chrome или задай DSH_PIXEL_LINT_CHROME', 'NO_CHROME')
}

/** Schemes a capture may use. Everything else (file:, data:, chrome:, …) is refused. */
const CAPTURE_SCHEMES = new Set(['http:', 'https:'])

/**
 * Resolve what a capture navigates to. Only http(s) URLs and local HTML files
 * inside the workspace are accepted, so the tool cannot be pointed at local
 * files elsewhere or at internal browser schemes.
 * @returns {Promise<{ url: string, kind: 'url' | 'file' }>}
 */
export async function resolveCaptureTarget(value, dir) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new PixelLintError('capture.url обязателен', 'BAD_CAPTURE')
  }
  const raw = value.trim()
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(raw)?.[1]?.toLowerCase()
  if (scheme !== undefined) {
    if (!CAPTURE_SCHEMES.has(`${scheme}:`)) {
      throw new PixelLintError(`схема ${scheme}: не поддерживается — только http(s) или локальный .html внутри рабочей папки`, 'BAD_CAPTURE')
    }
    let parsed
    try {
      parsed = new URL(raw)
    } catch {
      throw new PixelLintError(`некорректный URL: ${raw}`, 'BAD_CAPTURE')
    }
    if (parsed.username !== '' || parsed.password !== '') {
      throw new PixelLintError('URL с логином или паролем не принимается', 'BAD_CAPTURE')
    }
    return { url: parsed.href, kind: 'url' }
  }
  const workspace = await realpath(resolve(dir))
  let real
  try {
    real = await realpath(resolve(dir, raw))
  } catch {
    throw new PixelLintError(`локальный файл не найден: ${raw}`, 'BAD_CAPTURE')
  }
  if (real !== workspace && !real.startsWith(`${workspace}${sep}`)) {
    throw new PixelLintError('локальный файл вне рабочей папки: дай http(s) URL или файл внутри неё', 'BAD_CAPTURE')
  }
  if (!/\.html?$/i.test(real)) {
    throw new PixelLintError('локальный файл должен быть .html или .htm', 'BAD_CAPTURE')
  }
  return { url: pathToFileURL(real).href, kind: 'file' }
}

/** Accept only a real image file the comparison can read. */
export async function assertImageFile(file, label) {
  const extension = extname(file).toLowerCase()
  if (!['.png', '.jpg', '.jpeg', '.webp'].includes(extension)) {
    throw new PixelLintError(`${label}: нужен .png, .jpg или .webp — ${file}`, 'BAD_IMAGE')
  }
  let info
  try {
    info = await stat(file)
  } catch {
    throw new PixelLintError(`${label}: файл не найден: ${file}`, 'BAD_IMAGE')
  }
  if (!info.isFile()) throw new PixelLintError(`${label}: не файл: ${file}`, 'BAD_IMAGE')
  if (info.size > 64 * 1024 * 1024) throw new PixelLintError(`${label}: файл больше 64 MB`, 'BAD_IMAGE')
}

/** Accept only a check file that lives inside the workspace. */
export async function assertInsideTree(dir, file, label) {
  const root = await realpath(resolve(dir))
  let real
  try {
    real = await realpath(resolve(dir, file))
  } catch {
    throw new PixelLintError(`${label}: файл не найден: ${file}`, 'BAD_PATH')
  }
  if (real !== root && !real.startsWith(`${root}${sep}`)) {
    throw new PixelLintError(`${label}: файл вне рабочей папки: ${file}`, 'BAD_PATH')
  }
  return real
}

/**
 * When the user pins the validator scripts, refuse to run unverified code.
 * `DSH_PIXEL_LINT_VALIDATOR_SHA256` is a comma-separated pair of hashes for
 * validate-visual.sh and summarize-validation.sh.
 */
async function verifyValidatorIntegrity(scripts) {
  const pinned = process.env.DSH_PIXEL_LINT_VALIDATOR_SHA256
  if (typeof pinned !== 'string' || pinned.trim() === '') return
  const expected = pinned.split(',').map(value => value.trim().toLowerCase()).filter(Boolean)
  const files = [scripts.validate, scripts.summarize].slice(0, Math.max(1, expected.length))
  for (const [index, file] of files.entries()) {
    const want = expected[index]
    if (want === undefined) continue
    const got = createHash('sha256').update(await readFile(file)).digest('hex')
    if (got !== want) {
      throw new PixelLintError(`sha256 не совпал для ${file}: ожидался ${want}, получен ${got}`, 'VALIDATOR_INTEGRITY')
    }
  }
}

/**
 * Headless capture at an exact viewport with device pixel ratio 1, so the
 * result is comparable with another capture of the same page.
 */
export async function captureShot({ url, dir, width, height, dpr = 1, out }) {
  const binary = await pickChrome()
  const target = (await resolveCaptureTarget(url, dir)).url
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new PixelLintError('capture.width и capture.height — целые пиксели', 'BAD_CAPTURE')
  }
  await mkdir(dirname(out), { recursive: true })
  await rm(out, { force: true })
  // A throwaway profile: the capture never sees the user's cookies, extensions
  // or history, and it keeps Chrome's own state out of the home directory.
  const userDataDir = await mkdtemp(join(tmpdir(), 'dsh-pixel-lint-shot-'))
  const result = await run(binary, [
    '--headless=new',
    '--disable-gpu',
    `--user-data-dir=${userDataDir}`,
    `--crash-dumps-dir=${join(userDataDir, 'crash')}`,
    '--disable-breakpad',
    '--disable-crash-reporter',
    '--hide-scrollbars',
    '--force-prefers-reduced-motion',
    `--force-device-scale-factor=${dpr}`,
    `--window-size=${width},${height}`,
    '--virtual-time-budget=2000',
    `--screenshot=${out}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-sync',
    target,
  ], { timeout: CAPTURE_TIMEOUT_MS })
  await rm(userDataDir, { recursive: true, force: true }).catch(() => {})
  try {
    await access(out, FS.R_OK)
  } catch {
    const detail = (result.stderr || '').trim().split('\n').slice(0, 3).join(' · ')
    throw new PixelLintError(`Chrome не сделал скриншот: ${detail || 'пустой результат'}`, 'CAPTURE_FAILED')
  }
  const size = await imageSize(out)
  return { out, size, requested: { width: width * dpr, height: height * dpr } }
}
