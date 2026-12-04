import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { backgroundIndexSpawn } from '../src/cli/background-index.ts'
import { runCli, type CliContext } from '../src/cli/run.ts'
import { pluginDataDir } from '../src/core/index-location.ts'
import { tryRefreshLock } from '../src/core/refresh-lock.ts'

interface Captured {
  readonly code: number
  readonly stdout: string
}

function project(): { userData: string; run: (args: readonly string[]) => Promise<Captured> } {
  const base = mkdtempSync(join(tmpdir(), 'orca-sonar-background-'))
  after(() => {
    rmSync(base, { recursive: true, force: true })
  })
  const root = join(base, 'project')
  const userData = join(base, 'user-data')
  mkdirSync(root)
  writeFileSync(join(root, 'a.ts'), 'export function iota() {}\n')
  const run = async (args: readonly string[]): Promise<Captured> => {
    let stdout = ''
    const context: CliContext = {
      env: { ORCA_USER_DATA_PATH: userData },
      platform: process.platform,
      home: base,
      cwd: root,
      systemLocale: 'en-US',
      stdout: (text) => {
        stdout += text
      },
      stderr: () => undefined
    }
    return { code: await runCli(args, context), stdout }
  }
  return { userData, run }
}

test('a lookup starts its background index detached, windowless on Windows and holding no stdio', () => {
  const spawned = backgroundIndexSpawn(
    '/work/tree',
    { PATH: '/bin', ORCA_SONAR_WARMUP: '1' },
    '/node'
  )

  assert.equal(spawned.command, '/node')
  assert.ok(existsSync(String(spawned.args[0])), 'the entry point exists')
  assert.deepEqual(spawned.args.slice(1), ['index', '--background', '--root', '/work/tree'])
  assert.equal(spawned.options.detached, true)
  assert.equal(spawned.options.windowsHide, true)
  assert.equal(spawned.options.stdio, 'ignore')
  // The warm-up switch must not silence an update a lookup asked for.
  assert.deepEqual(spawned.options.env, { PATH: '/bin' })
})

test('a background index gives up at once while another process holds the index', async () => {
  const p = project()
  const install = await p.run(['install', '--json'])
  const lock = tryRefreshLock((JSON.parse(install.stdout) as { indexPath: string }).indexPath)
  assert.ok(lock)
  try {
    const started = Date.now()
    const result = await p.run(['index', '--background', '--json'])

    assert.equal(result.code, 0)
    assert.deepEqual(JSON.parse(result.stdout), { command: 'index', skipped: 'busy' })
    assert.ok(Date.now() - started < 2000)
  } finally {
    lock.release()
  }
})

test('a background index brings the index up to date when nothing else holds it', async () => {
  const p = project()

  const result = await p.run(['index', '--background', '--json'])
  const found = await p.run(['symbol', 'iota'])

  assert.equal(result.code, 0)
  assert.equal((JSON.parse(result.stdout) as { indexed: number }).indexed, 1)
  assert.equal(found.stdout, 'a.ts:1  function iota\n')
})

test('a background index does nothing once agents are switched off', async () => {
  const p = project()
  mkdirSync(pluginDataDir(p.userData), { recursive: true })
  writeFileSync(
    join(pluginDataDir(p.userData), 'storage.json'),
    JSON.stringify({ preferences: { agents: false, warmup: true } })
  )

  const result = await p.run(['index', '--background', '--json'])
  const status = await p.run(['status', '--json'])

  assert.equal(result.code, 0)
  assert.deepEqual(JSON.parse(result.stdout), { command: 'index', skipped: 'agents-off' })
  assert.equal((JSON.parse(status.stdout) as { exists: boolean }).exists, false)
})
