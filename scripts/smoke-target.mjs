/**
 * Target test: a comparison must be able to cover one part of the page and
 * ignore the rest. The decisive case is a page whose header differs while the
 * targeted card matches — the whole-page run fails, the targeted run passes.
 *
 *   node scripts/smoke-target.mjs
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { apply } from '../index.js'
import { openPage } from '../lib/cdp.mjs'

let passed = 0
let failed = 0
const ok = label => { passed += 1; console.log(`  ok   ${label}`) }
const bad = label => { failed += 1; console.log(`  FAIL ${label}`) }
const check = (condition, label) => { condition ? ok(label) : bad(label) }

const PAGE = (headerColor, cardPadding, cardColor) => `<!doctype html><html><head><meta charset="utf-8"><style>
*{margin:0;padding:0;box-sizing:border-box}
body{width:390px;height:844px;background:#fff;font-family:-apple-system,Helvetica,Arial,sans-serif}
.header{height:64px;background:${headerColor};color:#fff;display:flex;align-items:center;padding:0 24px;font-size:18px}
.page{padding:24px;display:flex;flex-direction:column;gap:16px}
.card{padding:${cardPadding}px;border-radius:12px;background:${cardColor};color:#fff}
.card p{font-size:14px;line-height:20px}
</style></head><body>
<div class="header">Заголовок</div>
<div class="page"><div class="card"><p>Текст в карточке</p></div></div>
</body></html>`

const dir = await mkdtemp(join(tmpdir(), 'pixel-lint-target-'))
const design = join(dir, 'design.html')
const cardDiff = join(dir, 'impl-card-diff.html')
const headerDiff = join(dir, 'impl-header-diff.html')

await writeFile(design, PAGE('#1d4ed8', 24, '#3b82f6'), 'utf8')
await writeFile(cardDiff, PAGE('#1d4ed8', 40, '#3b82f6'), 'utf8')      // only the card drifts
await writeFile(headerDiff, PAGE('#111827', 24, '#3b82f6'), 'utf8')   // only the header drifts

console.log('== reference from the design page')
const page = await openPage({ url: `file://${design}`, width: 390, height: 844 })
const reference = join(dir, 'reference.png')
const shot = await page.screenshotFullPage(reference)
await page.close()
check(shot.size.width === 390, `reference is 390 wide (got ${shot.size.width})`)

/** Mount the plugin on a throwaway Host context and return its tool. */
function mount(workspace) {
  const tools = []
  const ctx = {
    workingDirectory: { get: () => workspace },
    effect: fn => fn(),
    on: () => () => {},
    logger: { warn() {}, info() {} },
    inject: (_services, callback) => callback({ tools: { register: tool => tools.push(tool) } }),
    commands: { register: () => {} },
    webServer: { register: () => () => {} },
    get: () => undefined,
  }
  apply(ctx)
  return tools.find(tool => tool.name === 'pixel_validate')
}

const tool = mount(dir)
const agent = { session: { id: 'target-test', header: { cwd: dir } } }
const capture = { url: basename(cardDiff), width: 390, height: 844 }

console.log('== whole page: the card drift is caught')
const wholeCard = await tool.execute({ reference, capture, profile: 'strict' }, { agent })
check(wholeCard.ok === true, 'whole-page run succeeds')
if (wholeCard.ok !== true) console.log('   detail:', String(wholeCard.text).slice(0, 500))
check(wholeCard.pass === false, 'whole-page run fails on the card drift')

console.log('== targeted at the card: the same drift is caught')
const targeted = await tool.execute({ reference, capture, profile: 'strict', target: { selector: '.card' } }, { agent })
check(targeted.ok === true, 'targeted run succeeds')
check(targeted.pass === false, 'targeted run still fails on the drifted card')
check(/\.card/.test(targeted.text), 'text names the selector')

console.log('== decisive: header drifts, card matches')
const headerCapture = { url: basename(headerDiff), width: 390, height: 844 }
const wholeHeader = await tool.execute({ reference, capture: headerCapture, profile: 'strict' }, { agent })
check(wholeHeader.pass === false, 'whole-page run fails on the header drift')

const cardOnly = await tool.execute({ reference, capture: headerCapture, profile: 'strict', target: { selector: '.card' } }, { agent })
check(cardOnly.pass === true, 'targeted run PASSES: the header drift is outside the region')
check(/карточк|\.card/.test(cardOnly.text), 'targeted text explains what was compared')

console.log('== the region, not the page, is what got measured')
const last = JSON.parse(await (await import('node:fs/promises')).readFile(join(dir, '.dsh', 'pixel-lint', 'last.json'), 'utf8'))
check(last.target?.rect?.width > 0 && last.target.rect.width < 390, `stored region is a part of the page (${last.target?.rect?.width}×${last.target?.rect?.height})`)
check(last.report.image_dimensions.width === last.target.rect.width, 'report dimensions equal the region, not the full page')
check(last.target.measured === true, 'region was measured in the live page')

console.log('== text targeting and padding')
const byText = await tool.execute({ reference, capture: headerCapture, profile: 'strict', target: { text: 'Текст в карточке', pad: 4 } }, { agent })
check(byText.ok === true, 'text target resolves')
check(byText.pass === true, 'text target compares only that element')
const padded = JSON.parse(await (await import('node:fs/promises')).readFile(join(dir, '.dsh', 'pixel-lint', 'last.json'), 'utf8'))
check(padded.target.padded === 4, 'pad is recorded in the stored result')

console.log('== rect targeting from a plain image pair')
const rect = await tool.execute({
  reference,
  implementation: reference,
  profile: 'strict',
  target: { rect: { x: 0, y: 64, width: 390, height: 200 } },
}, { agent })
check(rect.ok === true && rect.pass === true, 'rect target compares an explicit region')

console.log('== refusals')
const noPage = await tool.execute({ reference, implementation: reference, profile: 'strict', target: { selector: '.card' } }, { agent })
check(noPage.ok === false && /capture/.test(noPage.text), 'selector without a page is explained')
const missing = await tool.execute({ reference, capture: headerCapture, profile: 'strict', target: { selector: '.nope' } }, { agent })
check(missing.ok === false && /не нашёлся/.test(missing.text), 'unknown selector is explained')
const twoShapes = await tool.execute({ reference, capture: headerCapture, target: { selector: '.card', text: 'Карточка' } }, { agent })
check(twoShapes.ok === false && /только одно/.test(twoShapes.text), 'two target shapes are refused')
const outside = await tool.execute({
  reference, implementation: reference, target: { rect: { x: 300, y: 800, width: 200, height: 200 } },
}, { agent })
check(outside.ok === false && /не помещается/.test(outside.text), 'a region outside the image is explained')

await rm(dir, { recursive: true, force: true })

console.log()
console.log(`passed: ${passed}   failed: ${failed}`)
if (failed > 0) process.exit(1)
