/**
 * Smoke test for the plugin's own modules, without DSH in the loop:
 * capture a page twice at the same viewport, then compare it with a drifted
 * copy and assert the numbers, the stored result and the compact summary.
 *
 *   node scripts/smoke.mjs
 */
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { captureShot, imageSize, pickChrome, resolveCaptureTarget, runValidator, validatorHome, validatorScripts } from '../lib/validator.mjs'
import { compactText, failures, readLast, readLastArgs, storeDir, writeLast, writeLastArgs } from '../lib/report.mjs'

let passed = 0
let failed = 0

function ok(label) { passed += 1; console.log(`  ok   ${label}`) }
function bad(label) { failed += 1; console.log(`  FAIL ${label}`) }
function check(condition, label) { condition ? ok(label) : bad(label) }

const home = validatorHome()
console.log(`validator home: ${home}`)
console.log(`validate: ${validatorScripts(home).validate}`)

const work = await mkdtemp(join(tmpdir(), 'pixel-lint-smoke-'))
process.env.PIXEL_VALIDATOR_HOME = home

const page = join(work, 'page.html')
await writeFile(page, `<!doctype html><html><head><meta charset="utf-8"><style>
*{margin:0;padding:0;box-sizing:border-box}
body{width:390px;height:844px;background:#fff;font-family:-apple-system,Helvetica,Arial,sans-serif}
.page{padding:24px}
h1{font-size:20px;line-height:28px;font-weight:600;color:#111827}
.card{margin-top:16px;padding:24px;border-radius:12px;background:#3b82f6;color:#fff}
.card p{font-size:14px;line-height:20px}
</style></head><body><div class="page"><h1>Экран</h1><div class="card"><p>Карточка</p></div></div></body></html>`, 'utf8')

console.log('== capture boundary')
const allowed = await resolveCaptureTarget(page, work)
check(allowed.url.startsWith('file://'), 'a local .html inside the workspace is accepted')
for (const [label, value] of [
  ['file:// outside the workspace', 'file:///etc/hosts'],
  ['an absolute path outside the workspace', '/etc/hosts'],
  ['a non-html local file', join(work, 'page.png')],
  ['a data: URL', 'data:text/html,<h1>x</h1>'],
  ['a chrome: URL', 'chrome://settings'],
]) {
  let refused = false
  try {
    await resolveCaptureTarget(value, work)
  } catch {
    refused = true
  }
  check(refused, `${label} is refused`)
}

// The capture and comparison sections need Chrome and the external validator
// scripts. A machine without them (CI, a fresh checkout) still checks the
// boundary above — the part this plugin must get right — and says what it skipped.
const chrome = await pickChrome().then(() => true).catch(() => false)
const validator = await access(validatorScripts(home).validate).then(() => true).catch(() => false)
if (!chrome || !validator) {
  console.log(`skip: Chrome ${chrome ? 'ok' : 'missing'}, validator scripts ${validator ? 'ok' : 'missing'}`)
  console.log(`passed: ${passed}   failed: ${failed}   (capture and comparison sections skipped)`)
  await rm(work, { recursive: true, force: true })
  process.exit(failed > 0 ? 1 : 0)
}

console.log('== capture')
const shotA = await captureShot({ url: page, dir: work, width: 390, height: 844, out: join(work, 'a.png') })
check(shotA.size.width === 390 && shotA.size.height === 844, `capture is 390x844 (got ${shotA.size.width}x${shotA.size.height})`)

const shotB = await captureShot({ url: page, dir: work, width: 390, height: 844, out: join(work, 'b.png') })
const sizeB = await imageSize(shotB.out)
check(sizeB.width === 390 && sizeB.height === 844, 'second capture has the same size')

console.log('== identical run is deterministic')
const identical = await runValidator({
  reference: shotA.out, implementation: shotB.out, profile: 'strict',
  output: join(work, 'report-identical.json'), workDir: work,
})
check(identical.report.global.diff_percent === 0, `identical diff is 0 (got ${identical.report.global.diff_percent})`)
check(identical.report.pass === true, 'identical run passes strict')

console.log('== drifted run is rejected')
const drifted = join(work, 'drifted.html')
await writeFile(drifted, (await readFile(page, 'utf8'))
  .replace('padding:24px}', 'padding:40px}')
  .replace('#3b82f6', '#111827')
  .replace('font-size:20px', 'font-size:24px'), 'utf8')
const shotC = await captureShot({ url: drifted, dir: work, width: 390, height: 844, out: join(work, 'c.png') })
const mismatch = await runValidator({
  reference: shotA.out, implementation: shotC.out, profile: 'strict',
  output: join(work, 'report-drift.json'), workDir: work,
})
check(mismatch.report.pass === false, 'drifted run fails strict')
check(mismatch.report.global.diff_percent > 0.8, `global diff above the strict limit (${mismatch.report.global.diff_percent} %)`)
const text = compactText({ report: mismatch.report, note: undefined, reportPath: 'report-drift.json' })
check(text.startsWith('FAIL'), 'compact text starts with FAIL')
check(failures(mismatch.report).length > 0, 'failing rows are listed')
check(text.includes('global'), 'compact text carries the global line')

console.log('== size mismatch is refused, --fit aligns')
const small = await captureShot({ url: page, dir: work, width: 389, height: 844, out: join(work, 'narrow.png') })
let refused = false
try {
  await runValidator({ reference: shotA.out, implementation: small.out, profile: 'strict', output: join(work, 'report-narrow.json'), workDir: work })
} catch (error) {
  refused = String(error?.message ?? '').length > 0
}
check(refused, 'mismatched sizes throw instead of comparing')
const fitted = await runValidator({
  reference: shotA.out, implementation: small.out, profile: 'strict', fit: true,
  output: join(work, 'report-fit.json'), workDir: work,
})
check(typeof fitted.note === 'string' && fitted.note.length > 0, 'fit records what it did to the frame')

console.log('== workspace store')
await writeLast(work, { at: new Date().toISOString(), profile: 'strict', report: mismatch.report, reference: 'a.png', implementation: 'c.png' })
const stored = await readLast(work)
check(stored?.report?.pass === false, 'last result round-trips through .dsh/pixel-lint/last.json')
check((await readFile(join(storeDir(work), 'last.json'), 'utf8')).includes('"report"'), 'last.json is on disk')
await writeLastArgs(work, { profile: 'portable', reference: 'a.png' })
check((await readLastArgs(work))?.profile === 'portable', 'last arguments round-trip')

await rm(work, { recursive: true, force: true })

console.log()
console.log(`passed: ${passed}   failed: ${failed}`)
if (failed > 0) process.exit(1)
