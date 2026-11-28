/**
 * A minimal Chrome DevTools Protocol driver over Node's built-in WebSocket.
 *
 * Needed for one thing the one-shot `--screenshot` flag cannot do: ask the page
 * where an element is, so a comparison can target «the card» instead of the
 * whole screen. Everything else still uses the cheap one-shot capture.
 */
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PixelLintError, pickChrome } from './validator.mjs'

/** How long Chrome may take to print its DevTools address. */
const LAUNCH_TIMEOUT_MS = 20_000

/** How long one protocol call may take. */
const CALL_TIMEOUT_MS = 20_000

/** How long a page may take to fire its load event. */
const LOAD_TIMEOUT_MS = 30_000

/** A tiny JSON-RPC client over one Chrome instance. */
class Connection {
  constructor(socket) {
    this.socket = socket
    this.nextId = 1
    this.pending = new Map()
    this.listeners = new Set()
  }

  send(method, params = {}, sessionId) {
    const id = this.nextId
    this.nextId += 1
    const message = { id, method, params }
    if (sessionId !== undefined) message.sessionId = sessionId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new PixelLintError(`CDP ${method} истёк по таймауту`, 'CDP_TIMEOUT'))
      }, CALL_TIMEOUT_MS)
      this.pending.set(id, {
        resolve: value => { clearTimeout(timer); resolve(value) },
        reject: error => { clearTimeout(timer); reject(error) },
      })
      try {
        this.socket.send(JSON.stringify(message))
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  onMessage(raw) {
    let message
    try {
      message = JSON.parse(String(raw))
    } catch {
      return
    }
    if (message.id !== undefined) {
      const entry = this.pending.get(message.id)
      if (entry === undefined) return
      this.pending.delete(message.id)
      if (message.error !== undefined) {
        entry.reject(new PixelLintError(`CDP: ${message.error.message ?? 'ошибка'}`, 'CDP_ERROR'))
      } else {
        entry.resolve(message.result ?? {})
      }
      return
    }
    for (const listener of this.listeners) listener(message)
  }

  once(method, sessionId, timeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.listeners.delete(listener)
        reject(new PixelLintError(`CDP: не дождались ${method}`, 'CDP_TIMEOUT'))
      }, timeoutMs)
      const listener = message => {
        if (message.method !== method) return
        if (sessionId !== undefined && message.sessionId !== undefined && message.sessionId !== sessionId) return
        clearTimeout(timer)
        this.listeners.delete(listener)
        resolve(message.params ?? {})
      }
      this.listeners.add(listener)
    })
  }

  close() {
    try { this.socket.close() } catch { /* already closed */ }
  }
}

/** Launch Chrome and return its browser-level WebSocket address. */
async function launchChrome({ chrome, userDataDir, width, height, dpr }) {
  const child = spawn(chrome, [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--disable-gpu',
    '--hide-scrollbars',
    '--force-prefers-reduced-motion',
    `--force-device-scale-factor=${dpr}`,
    `--window-size=${width},${height}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-sync',
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] })

  const address = await new Promise((resolve, reject) => {
    let buffer = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new PixelLintError(`Chrome не отдал DevTools-адрес: ${buffer.slice(0, 200) || 'нет вывода'}`, 'CDP_LAUNCH'))
    }, LAUNCH_TIMEOUT_MS)
    const onData = chunk => {
      buffer += String(chunk)
      const match = buffer.match(/DevTools listening on (ws:\/\/\S+)/)
      if (match !== null) {
        clearTimeout(timer)
        resolve(match[1])
      }
    }
    child.stderr.on('data', onData)
    child.on('error', error => {
      clearTimeout(timer)
      reject(new PixelLintError(`Chrome не запустился: ${error.message}`, 'CDP_LAUNCH'))
    })
    child.on('exit', code => {
      clearTimeout(timer)
      reject(new PixelLintError(`Chrome завершился при старте (код ${code})`, 'CDP_LAUNCH'))
    })
  })

  return { child, address }
}

/** Socket open as a promise. */
function openSocket(address) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(address)
    const timer = setTimeout(() => reject(new PixelLintError('CDP: сокет не открылся', 'CDP_LAUNCH')), CALL_TIMEOUT_MS)
    socket.addEventListener('open', () => { clearTimeout(timer); resolve(socket) })
    socket.addEventListener('error', event => {
      clearTimeout(timer)
      reject(new PixelLintError(`CDP: сокет упал (${String(event?.message ?? 'error')})`, 'CDP_LAUNCH'))
    })
  })
}

/** Expression that finds an element and reports its box in document coordinates. */
function locateExpression({ selector, text }) {
  const mode = selector !== undefined ? 'selector' : 'text'
  const value = String(selector ?? text ?? '')
  return `(() => {
    const mode = ${JSON.stringify(mode)};
    const value = ${JSON.stringify(value)};
    let element = null;
    if (mode === 'selector') {
      element = document.querySelector(value);
    } else {
      const wanted = value.trim();
      const all = Array.from(document.querySelectorAll('body *'));
      const area = node => { const rect = node.getBoundingClientRect(); return rect.width * rect.height; };
      const exact = all.filter(node => (node.innerText || '').trim() === wanted);
      const pool = exact.length > 0 ? exact : all.filter(node => (node.innerText || '').includes(wanted));
      element = pool.filter(node => node.getBoundingClientRect().width > 0).sort((a, b) => area(a) - area(b))[0] ?? null;
    }
    if (element === null) return { found: false };
    const rect = element.getBoundingClientRect();
    const scrollX = window.scrollX || 0;
    const scrollY = window.scrollY || 0;
    return {
      found: true,
      x: Math.round(rect.left + scrollX),
      y: Math.round(rect.top + scrollY),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      tag: element.tagName.toLowerCase(),
      hint: (typeof element.className === 'string' && element.className.trim() !== '')
        ? element.className.trim().slice(0, 80)
        : (element.id || ''),
    };
  })()`
}

/**
 * Open a page at an exact viewport and expose what the targeting needs.
 * @returns {Promise<{measure: Function, screenshotFullPage: Function, contentSize: Function, close: Function}>}
 */
export async function openPage({ url, width, height, dpr = 1 }) {
  const binary = await pickChrome()
  const userDataDir = await mkdtemp(join(tmpdir(), 'dsh-pixel-lint-cdp-'))
  const { child, address } = await launchChrome({ chrome: binary, userDataDir, width, height, dpr })
  const socket = await openSocket(address)
  const connection = new Connection(socket)
  socket.addEventListener('message', event => connection.onMessage(event.data))

  const shutdown = async () => {
    connection.close()
    try { child.kill('SIGTERM') } catch { /* already gone */ }
    await rm(userDataDir, { recursive: true, force: true }).catch(() => {})
  }

  try {
    const { targetId } = await connection.send('Target.createTarget', { url: 'about:blank' })
    const { sessionId } = await connection.send('Target.attachToTarget', { targetId, flatten: true })
    await connection.send('Page.enable', {}, sessionId)
    await connection.send('Runtime.enable', {}, sessionId)
    await connection.send('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor: dpr, mobile: false,
    }, sessionId)

    const loaded = connection.once('Page.loadEventFired', sessionId, LOAD_TIMEOUT_MS)
    await connection.send('Page.navigate', { url }, sessionId)
    await loaded
    // Let fonts settle and one frame paint, so geometry is final.
    await connection.send('Runtime.evaluate', {
      expression: 'document.fonts && document.fonts.ready ? document.fonts.ready.then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))) : new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))',
      awaitPromise: true,
      returnByValue: true,
    }, sessionId).catch(() => {})

    const evaluate = async expression => {
      const result = await connection.send('Runtime.evaluate', {
        expression, returnByValue: true, awaitPromise: true,
      }, sessionId)
      if (result.exceptionDetails !== undefined) {
        throw new PixelLintError(`страница упала на выражении: ${result.exceptionDetails.text ?? 'ошибка'}`, 'CDP_EVAL')
      }
      return result.result?.value
    }

    const contentSize = async () => {
      const metrics = await connection.send('Page.getLayoutMetrics', {}, sessionId)
      const box = metrics.cssContentSize ?? metrics.contentSize ?? { width, height }
      return { width: Math.ceil(box.width), height: Math.ceil(box.height) }
    }

    const measure = async target => {
      const located = await evaluate(locateExpression(target))
      if (located === undefined || located === null || located.found !== true) {
        throw new PixelLintError(
          `на странице не нашёлся ${target.selector !== undefined ? `селектор ${target.selector}` : `текст «${target.text}»`}`,
          'TARGET_NOT_FOUND',
        )
      }
      return located
    }

    const screenshotFullPage = async out => {
      const size = await contentSize()
      const shot = await connection.send('Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: true,
        clip: { x: 0, y: 0, width: size.width, height: size.height, scale: 1 },
      }, sessionId)
      await writeFile(out, Buffer.from(shot.data, 'base64'))
      return { out, size }
    }

    return { measure, screenshotFullPage, contentSize, evaluate, close: shutdown }
  } catch (error) {
    await shutdown()
    throw error
  }
}

/** Read a PNG produced by the page, for size checks in tests. */
export async function readPngSize(file) {
  const buffer = await readFile(file)
  return { bytes: buffer.length }
}
