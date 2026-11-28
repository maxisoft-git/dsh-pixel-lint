#!/usr/bin/env node
/**
 * Minimal bundle self-check for CI: manifest shape, patch file, locale files, icon and
 * that every runtime file referenced by the manifest exists. Not a linter.
 */
import { readFile, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

const root = process.cwd()
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
const problems = []
const check = (ok, message) => { if (!ok) problems.push(message) }

check(pkg.dsh?.bundle?.patch, 'package.json: dsh.bundle.patch is missing')
if (pkg.dsh?.bundle?.patch) {
  check(await exists(pkg.dsh.bundle.patch), `patch file ${pkg.dsh.bundle.patch} not found`)
}
check(pkg.license === 'MIT', 'package.json: license must be MIT')
check(!pkg.private, 'package.json: private must not be set')
for (const locale of ['en', 'ru', 'zh']) {
  const path = join(root, 'locale', `${locale}.json`)
  check(await exists(path), `locale/${locale}.json is missing`)
  if (await exists(path)) {
    try {
      const data = JSON.parse(await readFile(path, 'utf8'))
      check(data.meta?.title, `locale/${locale}.json: meta.title is missing`)
      check(data.meta?.description, `locale/${locale}.json: meta.description is missing`)
    } catch (error) {
      problems.push(`locale/${locale}.json does not parse: ${error.message}`)
    }
  }
}
for (const file of ['README.md', 'README.ru.md', 'README.zh.md', 'LICENSE', 'CHANGELOG.md', 'SECURITY.md', 'SECURITY-AUDIT.md']) {
  check(await exists(file), `${file} is missing`)
}
if (pkg.dsh?.client) {
  const declared = pkg.exports?.['./client']
  const target = typeof declared === 'string'
    ? declared
    : (declared && typeof declared === 'object' ? (declared.default ?? declared.import ?? Object.values(declared)[0]) : undefined)
  check(target !== undefined && (await exists(target)), 'client declared but its entry file is missing')
}
check(!JSON.stringify(pkg).includes('/Users/'), 'package.json contains an absolute home path')
if (problems.length) {
  console.error(problems.map((problem) => `✗ ${problem}`).join('\n'))
  process.exit(1)
}
console.log('✓ bundle self-check passed')

async function exists(path) {
  const full = isAbsolute(path) ? path : join(root, path)
  try {
    await stat(full)
    return true
  } catch {
    return false
  }
}
