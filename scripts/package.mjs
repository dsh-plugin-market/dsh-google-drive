#!/usr/bin/env node
/**
 * Build a portable copy of the Google Drive plugin for another computer.
 *
 *   node scripts/package.mjs [--out <dir>]
 *
 * Copies the files the bundle declares, runs the packaged self-test against
 * the copy (so a broken copy fails here, not there), and writes a zip beside
 * the output directory. Nothing machine-specific is copied: no credentials,
 * no tokens, no absolute paths.
 */
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(readFileSync(path.join(PACKAGE_DIR, 'package.json'), 'utf8'))

/** Resolve one `files` entry into paths relative to the package root. */
function expand(entry) {
  if (!entry.includes('*')) return [entry]
  // The manifest uses one form of wildcard: `dir/*.ext`.
  const match = /^(.*)\/\*\.([A-Za-z0-9]+)$/.exec(entry)
  if (match === null) throw new Error(`Unsupported files entry: ${entry}`)
  const dir = match[1]
  return readdirSync(path.join(PACKAGE_DIR, dir))
    .filter((name) => name.endsWith(`.${match[2]}`))
    .map((name) => `${dir}/${name}`)
}

const outIndex = process.argv.indexOf('--out')
const outRoot = outIndex >= 0 && typeof process.argv[outIndex + 1] === 'string'
  ? path.resolve(process.argv[outIndex + 1])
  : path.join(PACKAGE_DIR, 'dist')
const target = path.join(outRoot, manifest.name.replace(/^@/, '').replace(/\//g, '-'))

rmSync(target, { recursive: true, force: true })
mkdirSync(target, { recursive: true })

const copied = []
for (const entry of manifest.files ?? []) {
  for (const relative of expand(entry)) {
    const from = path.join(PACKAGE_DIR, relative)
    let exists = true
    try {
      statSync(from)
    } catch {
      exists = false
    }
    if (!exists) continue
    cpSync(from, path.join(target, relative), { recursive: true })
    copied.push(relative)
  }
}
console.log(`copied ${String(copied.length)} item(s) to ${target}`)

// The copy must pass the protocol self-test on its own.
const check = spawnSync(process.execPath, [path.join(target, 'mcp', 'selftest.mjs')], { encoding: 'utf8' })
process.stdout.write(check.stdout || '')
process.stderr.write(check.stderr || '')
if (check.status !== 0) {
  console.error('The packaged copy failed its self-test; not writing an archive.')
  process.exit(1)
}

const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '')
const zipPath = path.join(outRoot, `${manifest.name.replace(/^@/, '').replace(/\//g, '-')}-${manifest.version}-${stamp}.zip`)
const zip = spawnSync('powershell.exe', [
  '-NoProfile', '-NonInteractive', '-Command',
  `Compress-Archive -LiteralPath '${target}' -DestinationPath '${zipPath}' -Force`,
], { encoding: 'utf8' })
if (zip.status === 0) {
  console.log(`archive: ${zipPath}`)
} else {
  console.error('Could not create the zip; the directory above is complete and can be shipped as is.')
  process.stderr.write(zip.stderr || '')
}
writeFileSync(path.join(outRoot, 'PACKAGE-INFO.txt'), [
  `package: ${manifest.name}@${manifest.version}`,
  `source: ${PACKAGE_DIR}`,
  `built: ${new Date().toISOString()}`,
  '',
  'Install on another computer: DSH > Plugins > Add plugin > this directory (or unzip and pick the folder).',
  'Self-test before installing: node mcp/selftest.mjs',
].join('\n'))
