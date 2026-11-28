/**
 * Host-surface test: mounts the plugin on a fake Host context, then drives the
 * registered tool and the registered command exactly as DSH would. This covers
 * what scripts/smoke.mjs cannot: argument normalisation, the session-directory
 * lookup, the stored result, and the /pixels replay.
 *
 *   node scripts/smoke-host.mjs
 */
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, createPixelValidateTool } from '../index.js'

let passed = 0
let failed = 0
const ok = label => { passed += 1; console.log(`  ok   ${label}`) }
const bad = label => { failed += 1; console.log(`  FAIL ${label}`) }
const check = (condition, label) => { condition ? ok(label) : bad(label) }

const fixtures = '/tmp/imtest'
const reference = join(fixtures, 'ref.png')
const implementation = join(fixtures, 'impl.png')
const page = join(fixtures, 'ref.html')

for (const file of [reference, implementation, page]) {
  const info = await stat(file).catch(() => undefined)
  if (info === undefined) {
    console.error(`missing fixture: ${file} (run the smoke setup first)`)
    process.exit(2)
  }
}

/** A Host context narrow enough to mount the plugin and record its registrations. */
function fakeHost(dir) {
  const registered = { routes: [], tools: [], commands: [] }
  const ctx = {
    workingDirectory: { get: () => dir },
    effect(fn) { return fn() },
    on() { return () => {} },
    logger: { warn() {}, info() {} },
    inject(_services, callback) { callback({ tools: { register: tool => registered.tools.push(tool) } }) },
    commands: { register: command => registered.commands.push(command) },
    webServer: { register: route => { registered.routes.push(route); return () => {} } },
    get() { return undefined },
  }
  return { ctx, registered }
}

const dir = await mkdtemp(join(tmpdir(), 'pixel-lint-host-'))
const agent = { session: { id: 'fake-session', header: { cwd: dir } } }
const { ctx, registered } = fakeHost(dir)

console.log('== mounting')
apply(ctx)
check(registered.routes.some(entry => entry.path === '/api/pixel-lint/last'), 'route registered')
check(registered.tools.some(tool => tool.name === 'pixel_validate'), 'tool registered')
check(registered.commands.some(command => command.name === 'pixels'), 'command registered')
check(registered.commands[0].input?.hint?.length > 0, 'command input hint is non-empty')

const tool = registered.tools.find(entry => entry.name === 'pixel_validate')

console.log('== tool: existing screenshot')
const first = await tool.execute({ reference, implementation, profile: 'strict' }, { agent })
check(first.ok === true, 'run succeeds')
check(first.pass === false, 'drifted pair fails strict')
check(typeof first.text === 'string' && first.text.startsWith('FAIL'), 'text starts with FAIL')
check(first.text.includes('отчёт:'), 'text names the report path')
check((await stat(join(dir, '.dsh', 'pixel-lint', 'last.json'))).isFile(), 'last.json written for the panel')
check((await stat(join(dir, '.dsh', 'pixel-lint', 'report.json'))).isFile(), 'report.json written')

console.log('== tool: capture the implementation itself')
const captured = await tool.execute({
  reference,
  capture: { url: page, width: 390, height: 844 },
  profile: 'strict',
}, { agent })
check(captured.ok === true, 'capture run succeeds')
check(captured.text.startsWith('PASS'), 'identical capture passes strict')
check((await stat(join(dir, '.dsh', 'pixel-lint', 'implementation.png'))).isFile(), 'captured screenshot stored')

console.log('== tool: refusals are one line, not a stack')
const noReference = await tool.execute({}, { agent })
check(noReference.ok === false && noReference.text.includes('reference'), 'missing reference explained')
const bothMissing = await tool.execute({ reference }, { agent })
check(bothMissing.ok === false && bothMissing.text.includes('implementation'), 'missing implementation/capture explained')
const badProfile = await tool.execute({ reference, implementation, profile: 'nope' }, { agent })
check(badProfile.ok === false && badProfile.text.includes('неизвестный профиль'), 'unknown profile explained')
const badPath = await tool.execute({ reference: 'no-such-file.png', implementation }, { agent })
check(badPath.ok === false, 'unreadable reference reported')

console.log('== command: replay and explicit run')
const command = registered.commands.find(entry => entry.name === 'pixels')
const replay = await command.handler({ agent, rawInput: '' })
check(replay.kind === 'success', 'bare /pixels replays the last run')
check(typeof replay.text === 'string' && replay.text.includes('global'), 'replayed text carries the numbers')
const explicit = await command.handler({ agent, rawInput: `${reference} ${implementation} portable` })
check(explicit.kind === 'success', 'explicit /pixels <ref> <impl> <profile> runs')
check(explicit.text.includes('portable'), 'explicit profile honoured')
const broken = await command.handler({ agent, rawInput: 'only-one-path.png' })
check(broken.kind === 'error', 'incomplete arguments answered as an error, not a crash')

const empty = await mkdtemp(join(tmpdir(), 'pixel-lint-empty-'))
const emptyHost = fakeHost(empty)
apply(emptyHost.ctx)
const emptyCommand = emptyHost.registered.commands.find(entry => entry.name === 'pixels')
const nothingToReplay = await emptyCommand.handler({ agent: { session: { id: 'x', header: { cwd: empty } } }, rawInput: '' })
check(nothingToReplay.kind === 'error' && /нечего повторять/i.test(nothingToReplay.text), 'empty workspace explains there is nothing to replay')

await rm(dir, { recursive: true, force: true })
await rm(empty, { recursive: true, force: true })

console.log()
console.log(`passed: ${passed}   failed: ${failed}`)
if (failed > 0) process.exit(1)
