#!/usr/bin/env node
// Cloudflare-only build: moves every non-core page/route file out of app/,
// runs the OpenNext build, and always puts the files back. The full app exceeds
// the Workers startup CPU limit (error 10021). Vercel uses `next build` and
// never runs this script.
//
//   node scripts/cf-core-build.mjs            build
//   node scripts/cf-core-build.mjs --dry-run  list the files that would move
//   node scripts/cf-core-build.mjs --restore  put back files left by a killed run

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT = fileURLToPath(import.meta.url)
const ROOT = path.resolve(path.dirname(SCRIPT), '..')
export const STASH_DIR = '.cf-core-stash'
const OWNER_FILE = '.owner-pid'
const SIGNALS = /** @type {const} */ (['SIGINT', 'SIGTERM', 'SIGHUP'])
const KILL_GRACE_MS = 10_000

/**
 * @typedef {{ keepRouteFiles: string[], keepRoutePrefixes: string[] }} CoreManifest
 */

/** @returns {CoreManifest} */
export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(path.dirname(SCRIPT), 'cf-core-manifest.json'), 'utf8'))
}

/** @param {string} rel path relative to app/, with forward slashes */
export function isRouteFile(rel) {
  return /(^|\/)(page|route)\.(tsx|ts|jsx|js)$/.test(rel)
}

/**
 * Pages are kept on an exact match only; route handlers on a whole-segment
 * prefix, so `api/me` does not also keep `api/media`.
 * @param {string} rel path relative to app/
 * @param {CoreManifest} manifest
 */
export function shouldKeepRoute(rel, manifest) {
  if (manifest.keepRouteFiles.includes(rel)) return true
  if (!/(^|\/)route\.[^/]+$/.test(rel)) return false
  return manifest.keepRoutePrefixes.some((prefix) => rel.startsWith(`${prefix}/`))
}

/** @param {string} dir @returns {string[]} */
function listFiles(dir) {
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
    .sort()
}

/** @param {string} root @param {CoreManifest} manifest */
export function listExcludedRoutes(root, manifest) {
  // Include files a killed run left in the stash: a real run restores them first.
  const files = new Set([...listFiles(path.join(root, 'app')), ...listFiles(path.join(root, STASH_DIR))])
  return [...files].filter((rel) => isRouteFile(rel) && !shouldKeepRoute(rel, manifest)).sort()
}

/** @param {string} from @param {string} to */
function move(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true })
  fs.renameSync(from, to)
}

/** Refuse to touch a stash that belongs to a build still running. @param {string} stash */
function assertNotInUse(stash) {
  const ownerFile = path.join(stash, OWNER_FILE)
  if (!fs.existsSync(ownerFile)) return
  const pid = Number(fs.readFileSync(ownerFile, 'utf8'))
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return
  try {
    process.kill(pid, 0)
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ESRCH') return
  }
  throw new Error(`${stash} is in use by process ${pid}. If that is not a cf:build, delete ${ownerFile} and retry.`)
}

/**
 * Put stashed files back and remove the stash. A file that reappeared in app/
 * with different content is never overwritten: its stash copy stays and this throws.
 * @param {string} root
 */
export function restoreRoutes(root) {
  const stash = path.join(root, STASH_DIR)
  if (!fs.existsSync(stash)) return 0
  assertNotInUse(stash)
  const conflicts = []
  let restored = 0
  for (const rel of listFiles(stash)) {
    if (rel === OWNER_FILE) continue
    const from = path.join(stash, rel)
    const to = path.join(root, 'app', rel)
    if (!fs.existsSync(to)) {
      move(from, to)
      restored++
    } else if (!fs.readFileSync(from).equals(fs.readFileSync(to))) {
      conflicts.push(rel)
    }
  }
  if (conflicts.length > 0) {
    throw new Error(`Not overwriting changed files in app/; originals remain in ${STASH_DIR}:\n  ${conflicts.join('\n  ')}`)
  }
  fs.rmSync(stash, { recursive: true, force: true })
  return restored
}

/** @param {string} root @param {string[]} files */
export function stashRoutes(root, files) {
  const stash = path.join(root, STASH_DIR)
  fs.mkdirSync(stash)
  fs.writeFileSync(path.join(stash, OWNER_FILE), String(process.pid))
  for (const rel of files) move(path.join(root, 'app', rel), path.join(stash, rel))
}

/**
 * Stash, build, restore. Resolves to the build's exit code (128 + n on a signal).
 * @param {{ root: string, manifest: CoreManifest, command: string, args: string[] }} options
 * @returns {Promise<number>}
 */
export async function runCoreBuild({ root, manifest, command, args }) {
  /** @type {import('node:child_process').ChildProcess | undefined} */
  let child
  /** @type {NodeJS.Signals | undefined} */
  let interrupted
  /** @type {NodeJS.Timeout | undefined} */
  let killTimer

  // The build runs in its own process group so a signal reaches `next build`
  // too, and files are restored only after the build has stopped.
  /** @param {NodeJS.Signals} signal */
  const killBuild = (signal) => {
    if (!child?.pid) return
    try {
      process.kill(-child.pid, signal)
    } catch {
      // The group has already exited.
    }
  }
  /** @param {NodeJS.Signals} signal */
  const onSignal = (signal) => {
    interrupted ??= signal
    killBuild(signal)
    killTimer ??= setTimeout(() => killBuild('SIGKILL'), KILL_GRACE_MS)
  }

  for (const signal of SIGNALS) process.on(signal, onSignal)
  try {
    const recovered = restoreRoutes(root)
    if (recovered > 0) console.log(`[cf-core] restored ${recovered} files left by an earlier run`)
    const excluded = listExcludedRoutes(root, manifest)
    try {
      stashRoutes(root, excluded)
      console.log(`[cf-core] building without ${excluded.length} non-core route files`)
      const code = await new Promise((resolve, reject) => {
        child = spawn(command, args, {
          cwd: root,
          stdio: ['ignore', 'inherit', 'inherit'],
          detached: true,
          env: { ...process.env, HANDSEL_CF_BUILD: '1', pnpm_config_verify_deps_before_run: 'false' },
        })
        child.on('error', reject)
        child.on('exit', (exitCode, signal) => resolve(exitCode ?? 128 + (signal ? os.constants.signals[signal] : 1)))
      })
      return interrupted ? 128 + os.constants.signals[interrupted] : code
    } finally {
      // Stop anything the build left running before its inputs change.
      if (interrupted) killBuild('SIGKILL')
      const restored = restoreRoutes(root)
      console.log(`[cf-core] restored ${restored} route files`)
    }
  } finally {
    clearTimeout(killTimer)
    for (const signal of SIGNALS) process.off(signal, onSignal)
  }
}

/** @param {string[]} argv @returns {Promise<number>} */
async function main(argv) {
  const [option, ...rest] = argv
  if (rest.length > 0 || (option && option !== '--dry-run' && option !== '--restore')) {
    console.error('Usage: node scripts/cf-core-build.mjs [--dry-run | --restore]')
    return 2
  }
  if (option === '--restore') {
    console.log(`[cf-core] restored ${restoreRoutes(ROOT)} route files`)
    return 0
  }
  const manifest = loadManifest()
  if (option === '--dry-run') {
    const excluded = listExcludedRoutes(ROOT, manifest)
    for (const rel of excluded) console.log(rel)
    console.log(`[cf-core] ${excluded.length} route files would be excluded`)
    return 0
  }
  return runCoreBuild({
    root: ROOT,
    manifest,
    command: path.join(ROOT, 'node_modules/.bin/opennextjs-cloudflare'),
    args: ['build'],
  })
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(SCRIPT)) {
  try {
    process.exitCode = await main(process.argv.slice(2))
  } catch (error) {
    console.error(`[cf-core] ${error instanceof Error ? error.message : error}`)
    process.exitCode = 1
  }
}
