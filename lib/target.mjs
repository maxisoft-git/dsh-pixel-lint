/**
 * "Compare only this part of the page."
 *
 * A target is a CSS selector, a visible text, or an explicit rectangle. The
 * selector and text forms are measured inside the live page over CDP; the
 * resulting box is then cut out of both images, so the diff, the thresholds and
 * the report all describe that region and nothing else.
 */
import { execFile } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { imageSize, PixelLintError } from './validator.mjs'

/** Run one ImageMagick crop. */
function magick(args) {
  return new Promise(resolve => {
    execFile('magick', args, { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 }, (error, _stdout, stderr) => {
      resolve({ error, stderr: String(stderr ?? '') })
    })
  })
}

/** Accept only the documented target shapes. */
export function validateTarget(target) {
  if (target === undefined || target === null) return undefined
  if (typeof target !== 'object') throw new PixelLintError('target должен быть объектом: selector, text или rect', 'BAD_TARGET')
  const hasSelector = typeof target.selector === 'string' && target.selector.trim() !== ''
  const hasText = typeof target.text === 'string' && target.text.trim() !== ''
  const hasRect = target.rect !== undefined && target.rect !== null
  const shapes = [hasSelector, hasText, hasRect].filter(Boolean).length
  if (shapes === 0) throw new PixelLintError('target пуст: нужен selector, text или rect', 'BAD_TARGET')
  if (shapes > 1) throw new PixelLintError('target допускает только одно из selector, text, rect', 'BAD_TARGET')

  const pad = target.pad === undefined ? 0 : Number(target.pad)
  if (!Number.isFinite(pad) || pad < 0) throw new PixelLintError('target.pad — неотрицательное число пикселей', 'BAD_TARGET')

  if (hasRect) {
    const rect = target.rect
    for (const key of ['x', 'y', 'width', 'height']) {
      if (!Number.isFinite(Number(rect?.[key]))) {
        throw new PixelLintError(`target.rect.${key} должен быть числом`, 'BAD_TARGET')
      }
    }
    if (Number(rect.width) <= 0 || Number(rect.height) <= 0) {
      throw new PixelLintError('target.rect.width и height должны быть > 0', 'BAD_TARGET')
    }
  }
  return {
    selector: hasSelector ? target.selector.trim() : undefined,
    text: hasText ? target.text.trim() : undefined,
    rect: hasRect ? {
      x: Math.round(Number(target.rect.x)),
      y: Math.round(Number(target.rect.y)),
      width: Math.round(Number(target.rect.width)),
      height: Math.round(Number(target.rect.height)),
    } : undefined,
    pad: Math.round(pad),
  }
}

/** Short human label for messages and the sidebar. */
export function describeTarget(target) {
  if (target === undefined) return undefined
  if (target.selector !== undefined) return `селектор ${target.selector}`
  if (target.text !== undefined) return `текст «${target.text}»`
  if (target.rect !== undefined) {
    const { x, y, width, height } = target.rect
    return `прямоугольник ${width}×${height} в (${x}, ${y})`
  }
  return undefined
}

/** Grow a rect by `pad` on every side, keeping it inside the given bounds. */
export function padRect(rect, pad, bounds) {
  if (pad <= 0) return rect
  const x = Math.max(0, rect.x - pad)
  const y = Math.max(0, rect.y - pad)
  const right = bounds === undefined ? rect.x + rect.width + pad : Math.min(bounds.width, rect.x + rect.width + pad)
  const bottom = bounds === undefined ? rect.y + rect.height + pad : Math.min(bounds.height, rect.y + rect.height + pad)
  return { x, y, width: right - x, height: bottom - y }
}

/** The box to compare: measured in the page, or taken as given. */
export async function resolveRect({ target, page }) {
  if (target.rect !== undefined) {
    return { rect: target.rect, measured: false, element: undefined }
  }
  if (page === undefined) {
    throw new PixelLintError('target по selector/text требует capture.url — иначе негде измерять элемент', 'TARGET_NEEDS_PAGE')
  }
  const located = await page.measure({ selector: target.selector, text: target.text })
  const rect = { x: located.x, y: located.y, width: located.width, height: located.height }
  if (rect.width <= 0 || rect.height <= 0) {
    throw new PixelLintError(`у найденного элемента нулевой размер: ${describeTarget(target)}`, 'TARGET_EMPTY')
  }
  return {
    rect,
    measured: true,
    element: {
      tag: located.tag,
      hint: located.hint,
      label: describeTarget(target),
    },
  }
}

/** The same rect must fit in the reference, or the comparison is meaningless. */
export function assertRectInside(rect, bounds, what) {
  if (rect.x < 0 || rect.y < 0) {
    throw new PixelLintError(`target выходит за левый/верхний край ${what}: (${rect.x}, ${rect.y})`, 'TARGET_OUTSIDE')
  }
  if (rect.x + rect.width > bounds.width || rect.y + rect.height > bounds.height) {
    throw new PixelLintError(
      `target ${rect.width}×${rect.height} в (${rect.x}, ${rect.y}) не помещается в ${what} ${bounds.width}×${bounds.height}`,
      'TARGET_OUTSIDE',
    )
  }
}

/**
 * Cut the same region out of both images.
 * @returns {{reference: string, implementation: string, rect: object, referenceSize: object, implementationSize: object}}
 */
export async function cropPair({ reference, implementation, rect, outReference, outImplementation }) {
  const referenceSize = await imageSize(reference)
  const implementationSize = await imageSize(implementation)
  assertRectInside(rect, referenceSize, 'эталон')
  assertRectInside(rect, implementationSize, 'снимок реализации')

  await mkdir(dirname(outReference), { recursive: true })
  await mkdir(dirname(outImplementation), { recursive: true })
  const geometry = `${rect.width}x${rect.height}+${rect.x}+${rect.y}`
  const left = await magick([reference, '-crop', geometry, '+repage', outReference])
  if (left.error !== null && left.error !== undefined) {
    throw new PixelLintError(`не удалось вырезать область из эталона: ${left.stderr.trim()}`, 'CROP_FAILED')
  }
  const right = await magick([implementation, '-crop', geometry, '+repage', outImplementation])
  if (right.error !== null && right.error !== undefined) {
    throw new PixelLintError(`не удалось вырезать область из реализации: ${right.stderr.trim()}`, 'CROP_FAILED')
  }
  return { reference: outReference, implementation: outImplementation, rect, referenceSize, implementationSize }
}
