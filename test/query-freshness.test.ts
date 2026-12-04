import assert from 'node:assert/strict'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { runCli, type CliContext } from '../src/cli/run.ts'
import { LIVE_SCAN_MAX_FILES } from '../src/core/tree-changes.ts'
import { tryRefreshLock } from '../src/core/refresh-lock.ts'

interface Captured {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

interface Project {
  readonly root: string
  readonly userData: string
  readonly started: string[]
  readonly run: (args: readonly string[]) => Promise<Captured>
  readonly write: (path: string, text: string) => void
}

function project(): Project {
  const base = mkdtempSync(join(tmpdir(), 'orca-sonar-fresh-'))
  after(() => {
    rmSync(base, { recursive: true, force: true })
  })
  const root = join(realpathSync.native(base), 'project')
  const userData = join(base, 'user-data')
  mkdirSync(join(root, 'src'), { recursive: true })
  const started: string[] = []
  const run = async (args: readonly string[]): Promise<Captured> => {
    let stdout = ''
    let stderr = ''
    const context: CliContext = {
      env: { ORCA_USER_DATA_PATH: userData },
      platform: process.platform,
      home: base,
      cwd: root,
      systemLocale: 'en-US',
      startBackgroundIndex: (workspaceRoot) => {
        started.push(workspaceRoot)
      },
      stdout: (text) => {
        stdout += text
      },
      stderr: (text) => {
        stderr += text
      }
    }
    return { code: await runCli(args, context), stdout, stderr }
  }
  // A later mtime, so a rewrite within the same millisecond still reads as changed.
  let tick = Date.now() + 10_000
  const write = (path: string, text: string): void => {
    const absolute = join(root, ...path.split('/'))
    writeFileSync(absolute, text)
    tick += 1000
    utimesSync(absolute, new Date(tick), new Date(tick))
  }
  return { root, userData, started, run, write }
}

function lines(output: string): string[] {
  return output.split('\n').filter((line) => line.length > 0)
}

async function indexed(p: Project): Promise<void> {
  const result = await p.run(['index'])
  assert.equal(result.code, 0)
}

test('a lookup on an unchanged tree answers from the index, writes nothing and starts no refresh', async () => {
  const p = project()
  p.write('src/a.ts', 'export function alpha() {}\n')
  await indexed(p)

  const found = await p.run(['symbol', 'alpha', '--json'])

  assert.equal(found.code, 0)
  assert.equal(found.stderr, '')
  const payload = JSON.parse(found.stdout) as { results: unknown[]; freshness: unknown }
  assert.deepEqual(payload.results, [
    { path: 'src/a.ts', line: 1, name: 'alpha', kind: 'function' }
  ])
  assert.deepEqual(payload.freshness, { current: true, unchecked: 0 })
  assert.deepEqual(p.started, [])
})

test('a file added since indexing is searched directly, and the refresh is left to the background', async () => {
  const p = project()
  p.write('src/a.ts', 'export function alpha() {}\n')
  await indexed(p)
  p.write('src/b.ts', 'const unused = 1\nexport function betaRay() {}\n')

  const symbol = await p.run(['symbol', 'betaRay'])
  const find = await p.run(['find', 'beta', 'ray'])
  const status = await p.run(['status', '--json'])

  assert.equal(symbol.stdout, 'src/b.ts:2  function betaRay\n')
  assert.equal(symbol.stderr, '')
  // betaRay is one word, as in the index.
  assert.equal(find.stdout, 'No matches for "beta ray".\n')
  assert.deepEqual(lines((await p.run(['find', 'betaRay'])).stdout), [
    'src/b.ts:2  export function betaRay() {}'
  ])
  // The lookup never wrote it into the index: only the background refresh will.
  assert.equal((JSON.parse(status.stdout) as { files: number }).files, 1)
  assert.ok(p.started.length >= 1)
  assert.ok(p.started.every((root) => root === p.root))
})

test('a file changed since indexing is never answered from its old lines', async () => {
  const p = project()
  p.write('src/a.ts', 'export function oldName() {}\nconst marker = "gamma"\n')
  await indexed(p)
  p.write('src/a.ts', '// moved down\n// again\nexport function newName() {}\n')

  const gone = await p.run(['symbol', 'oldName', '--json'])
  const fresh = await p.run(['symbol', 'newName'])
  const oldText = await p.run(['find', 'gamma'])

  assert.deepEqual((JSON.parse(gone.stdout) as { results: unknown[] }).results, [])
  assert.equal(fresh.stdout, 'src/a.ts:3  function newName\n')
  assert.equal(oldText.stdout, 'No matches for "gamma".\n')
})

test('a file deleted since indexing is never returned', async () => {
  const p = project()
  p.write('src/a.ts', 'export function deltaForce() {}\n')
  p.write('src/keep.ts', 'export function keeper() {}\n')
  await indexed(p)
  unlinkSync(join(p.root, 'src', 'a.ts'))

  const symbol = await p.run(['symbol', 'deltaForce'])
  const find = await p.run(['find', 'deltaForce'])

  assert.equal(symbol.stdout, 'No matches for "deltaForce".\n')
  assert.equal(find.stdout, 'No matches for "deltaForce".\n')
  assert.equal(symbol.stderr, '')
})

test('the direct search matches words the way the index does: whole words, any case, accents ignored', async () => {
  const p = project()
  p.write('src/a.ts', 'export const x = 1\n')
  await indexed(p)
  p.write('src/b.ts', 'const Café_Total = 1\nconst cafe = invoiceTotal\nconst café = 2 // total\n')

  const found = await p.run(['find', 'CAFE', 'total'])

  assert.deepEqual(lines(found.stdout), ['src/b.ts:3  const café = 2 // total'])
})

test('with no index yet, a lookup in a plain folder searches the files directly, says so and starts the build', async () => {
  const p = project()
  p.write('src/a.ts', 'export function epsilon() {}\n')

  const found = await p.run(['symbol', 'epsilon', '--json'])

  assert.equal(found.code, 0)
  const payload = JSON.parse(found.stdout) as {
    results: unknown[]
    freshness: { current: boolean; reason: string }
  }
  assert.deepEqual(payload.results, [
    { path: 'src/a.ts', line: 1, name: 'epsilon', kind: 'function' }
  ])
  assert.equal(payload.freshness.reason, 'no-index')
  assert.equal(payload.freshness.current, true)
  assert.match(found.stderr, /No index yet/)
  assert.deepEqual(p.started, [p.root])
  const status = await p.run(['status', '--json'])
  assert.equal((JSON.parse(status.stdout) as { files: number }).files, 0)
})

test('more changed files than a lookup reads directly: their old lines are left out and the answer says it may miss them', async () => {
  const p = project()
  p.write('src/a.ts', 'export function zeta() {}\n')
  await indexed(p)
  for (let n = 0; n <= LIVE_SCAN_MAX_FILES; n++) {
    p.write(`src/new${String(n)}.ts`, `export function many${String(n)}() {}\n`)
  }
  p.write('src/a.ts', 'export function zetaRenamed() {}\n')

  const stale = await p.run(['symbol', 'zeta', '--json'])

  const payload = JSON.parse(stale.stdout) as {
    results: unknown[]
    freshness: { current: boolean; unchecked: number }
  }
  assert.deepEqual(payload.results, [])
  assert.equal(payload.freshness.current, false)
  assert.ok(payload.freshness.unchecked >= 1)
  assert.match(stale.stderr, /may miss/)
  assert.equal(p.started.length, 1)
})

test('while another process updates the index, a lookup still answers at once from the index and the files', async () => {
  const p = project()
  p.write('src/a.ts', 'export function eta() {}\n')
  const install = await p.run(['install', '--json'])
  await indexed(p)
  p.write('src/b.ts', 'export function theta() {}\n')
  const lock = tryRefreshLock((JSON.parse(install.stdout) as { indexPath: string }).indexPath)
  assert.ok(lock)
  try {
    const known = await p.run(['symbol', 'eta'])
    const added = await p.run(['symbol', 'theta'])

    assert.equal(known.stdout, 'src/a.ts:1  function eta\n')
    assert.equal(added.stdout, 'src/b.ts:1  function theta\n')
    assert.equal(added.stderr, '')
  } finally {
    lock.release()
  }
})
