/**
 * Report shaping and the per-workspace "last result" store.
 *
 * Everything the model, the command and the sidebar tab show comes from one
 * JSON report, so the three surfaces cannot disagree.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Where a workspace keeps its last result and captured screenshots. */
export function storeDir(workspaceDir) {
  return join(workspaceDir, '.dsh', 'pixel-lint')
}

/**
 * Create the store and keep its artifacts out of git: captured screenshots can
 * show an authenticated page or a local file, so they must never be committed
 * by accident.
 */
export async function ensureStore(workspaceDir) {
  const dir = storeDir(workspaceDir)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, '.gitignore'), '*\n', { flag: 'wx' }).catch(() => {})
  return dir
}

/** The JSON the sidebar tab reads. */
export function lastPath(workspaceDir) {
  return join(storeDir(workspaceDir), 'last.json')
}

/** Two decimals without a trailing `.0`. */
function n(value, digits = 2) {
  const number = Number(value)
  if (!Number.isFinite(number)) return '—'
  const rounded = Number(number.toFixed(digits))
  return String(rounded)
}

/** `PASS` / `FAIL` for a boolean. */
export function verdict(pass) {
  return pass === true ? 'PASS' : 'FAIL'
}

/** Worst row of a group, ranked by value relative to its own threshold. */
function worst(rows, valueField, thresholdField) {
  if (!Array.isArray(rows) || rows.length === 0) return undefined
  return [...rows].sort((left, right) => {
    const a = Number(left?.[valueField] ?? 0) / Math.max(Number(left?.[thresholdField] ?? 1) || 1, 0.0001)
    const b = Number(right?.[valueField] ?? 0) / Math.max(Number(right?.[thresholdField] ?? 1) || 1, 0.0001)
    return a - b
  }).pop()
}

/** `passed/total` plus the worst offender of one group. */
function groupLine(label, rows, valueField, thresholdField, unit) {
  const list = Array.isArray(rows) ? rows : []
  if (list.length === 0) return `${label.padEnd(8)} —`
  const ok = list.filter(row => row?.pass === true).length
  const top = worst(list, valueField, thresholdField)
  if (top === undefined) return `${label.padEnd(8)} ${ok}/${list.length}`
  return `${label.padEnd(8)} ${ok}/${list.length} ok · ${top.id} ${n(top[valueField])}${unit} (≤${n(top[thresholdField])}${unit})`
}

/** Every failing row, most severe first, capped. */
export function failures(report, limit = 8) {
  const rows = []
  for (const row of report?.sections ?? []) {
    if (row?.pass === false) rows.push({ id: row.id, kind: 'section', value: n(row.diff_percent), unit: ' %', limit: n(row.threshold_percent), ratio: Number(row.diff_percent) / Math.max(Number(row.threshold_percent), 0.0001) })
  }
  for (const row of report?.color_checks ?? []) {
    if (row?.pass === false) rows.push({ id: row.id, kind: 'colour', value: n(row.delta_e), unit: ' ΔE', limit: n(row.threshold_delta_e), ratio: Number(row.delta_e) / Math.max(Number(row.threshold_delta_e), 0.0001) })
  }
  for (const row of report?.text_checks ?? []) {
    if (row?.pass === false) rows.push({ id: row.id, kind: 'text', value: n(row.drift_px), unit: ' px', limit: n(row.threshold_px), ratio: Number(row.drift_px) / Math.max(Number(row.threshold_px), 0.0001) })
  }
  for (const row of report?.spacing_checks ?? []) {
    if (row?.pass === false) rows.push({ id: row.id, kind: 'spacing', value: n(row.drift_px), unit: ' px', limit: n(row.threshold_px), ratio: Number(row.drift_px) / Math.max(Number(row.threshold_px), 0.0001) })
  }
  if (report?.global?.pass === false) {
    rows.unshift({ id: 'global', kind: 'global', value: n(report.global.diff_percent), unit: ' %', limit: n(report.global.threshold_percent), ratio: Number(report.global.diff_percent) / Math.max(Number(report.global.threshold_percent), 0.0001) })
  }
  return rows.sort((left, right) => right.ratio - left.ratio).slice(0, limit)
}

/**
 * The model-facing summary: verdict, one line per check group, the failing rows,
 * and where the full report lives. Bounded — never the whole JSON.
 */
export function compactText({ report, note, reportPath, implementationLabel }) {
  const size = report?.image_dimensions
  const lines = []
  lines.push(`${verdict(report?.pass)} · ${report?.profile ?? '—'} · ${size ? `${size.width}×${size.height}` : '—'}${implementationLabel ? ` · ${implementationLabel}` : ''}`)
  lines.push(`global   ${n(report?.global?.diff_percent)} % (≤${n(report?.global?.threshold_percent)} %)`)
  lines.push(groupLine('sections', report?.sections, 'diff_percent', 'threshold_percent', ' %'))
  lines.push(groupLine('colors', report?.color_checks, 'delta_e', 'threshold_delta_e', ' ΔE'))
  lines.push(groupLine('text', report?.text_checks, 'drift_px', 'threshold_px', ' px'))
  lines.push(groupLine('spacing', report?.spacing_checks, 'drift_px', 'threshold_px', ' px'))
  const fails = failures(report)
  if (fails.length > 0) {
    lines.push('')
    for (const row of fails) lines.push(`! ${row.id} [${row.kind}] ${row.value}${row.unit} > ${row.limit}${row.unit}`)
  }
  if (note !== undefined && note !== '') {
    lines.push('')
    lines.push(`внимание: ${note}`)
  }
  if (reportPath !== undefined && reportPath !== '') {
    lines.push('')
    lines.push(`отчёт: ${reportPath}`)
  }
  return lines.join('\n')
}

/** Write the last result so the sidebar tab can render it without a model turn. */
export async function writeLast(workspaceDir, payload) {
  const dir = storeDir(workspaceDir)
  await mkdir(dir, { recursive: true })
  const file = lastPath(workspaceDir)
  const temporary = `${file}.${process.pid}.tmp`
  await writeFile(temporary, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  await rename(temporary, file)
  return file
}

/** Read the last result of a workspace, or undefined when there is none. */
export async function readLast(workspaceDir) {
  try {
    return JSON.parse(await readFile(lastPath(workspaceDir), 'utf8'))
  } catch {
    return undefined
  }
}

/** Remember the arguments of the last run so `/pixels` can repeat it. */
export async function writeLastArgs(workspaceDir, args) {
  const dir = storeDir(workspaceDir)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'last-args.json'), `${JSON.stringify(args, null, 2)}\n`, 'utf8')
}

/** The arguments of the last run, or undefined. */
export async function readLastArgs(workspaceDir) {
  try {
    return JSON.parse(await readFile(join(storeDir(workspaceDir), 'last-args.json'), 'utf8'))
  } catch {
    return undefined
  }
}

/** Home-relative display of a path, so a report line stays short. */
export function short(path) {
  if (typeof path !== 'string') return ''
  const home = homedir()
  return path.startsWith(home) ? `~${path.slice(home.length)}` : path
}
