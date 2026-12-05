import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { runCli, type CliContext } from '../src/cli/run.ts'
import { blobHash } from '../src/core/content-hash.ts'
import { openIndex } from '../src/core/index-store.ts'
import { refreshIndex } from '../src/core/refresh-index.ts'
import { resolveWorkspace } from '../src/core/workspace.ts'
import { git } from './git-fixture.ts'

interface Captured {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

interface Repo {
  readonly base: string
  readonly repo: string
  readonly run: (cwd: string, args: readonly string[]) => Promise<Captured>
  readonly addWorktree: (name: string) => string
}

const FILES: Readonly<Record<string, string>> = {
  'src/alpha.ts': 'export function alphaOne() {}\n',
  'src/beta.ts': 'export function betaTwo() {}\n',
  'src/gamma.ts': 'export const gammaThree = 3\n'
}

function repository(): Repo {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'orca-sonar-shared-')))
  const repo = join(base, 'repo')
  const userData = join(base, 'user-data')
  mkdirSync(join(repo, 'src'), { recursive: true })
  git(repo, ['init', '--quiet', '--initial-branch=main'])
  for (const [path, text] of Object.entries(FILES)) {
    writeFileSync(join(repo, path), text)
  }
  git(repo, ['add', '.'])
  git(repo, ['commit', '--quiet', '-m', 'initial'])
  const worktrees: string[] = []
  after(() => {
    for (const path of worktrees) {
      git(repo, ['worktree', 'remove', '--force', path])
    }
    rmSync(base, { recursive: true, force: true })
  })
  const run = async (cwd: string, args: readonly string[]): Promise<Captured> => {
    let stdout = ''
    let stderr = ''
    const context: CliContext = {
      env: { ORCA_USER_DATA_PATH: userData },
      platform: process.platform,
      home: base,
      cwd,
      systemLocale: 'en-US',
      stdout: (text) => {
        stdout += text
      },
      stderr: (text) => {
        stderr += text
      }
    }
    const code = await runCli(args, context)
    return { code, stdout, stderr }
  }
  const addWorktree = (name: string): string => {
    const path = join(base, name)
    git(repo, ['worktree', 'add', '--quiet', '--detach', path, 'HEAD'])
    worktrees.push(path)
    return path
  }
  return { base, repo, run, addWorktree }
}

interface IndexSummary {
  readonly indexed: number
  readonly unchanged: number
  readonly removed: number
}

async function indexJson(r: Repo, cwd: string): Promise<IndexSummary> {
  const result = await r.run(cwd, ['index', '--json'])
  assert.equal(result.code, 0, result.stderr)
  const { indexed, unchanged, removed } = JSON.parse(result.stdout) as IndexSummary
  return { indexed, unchanged, removed }
}

async function findJson(r: Repo, cwd: string, query: string): Promise<unknown[]> {
  const result = await r.run(cwd, ['find', query, '--json'])
  assert.equal(result.code, 0, result.stderr)
  return (JSON.parse(result.stdout) as { results: unknown[] }).results
}

test('a new worktree of an indexed repository reuses the lines of every file whose content matches', async () => {
  const r = repository()
  assert.equal((await indexJson(r, r.repo)).indexed, 3)
  const fresh = r.addWorktree('fresh')

  const summary = await indexJson(r, fresh)

  assert.deepEqual(summary, { indexed: 0, unchanged: 3, removed: 0 })
  assert.deepEqual(await findJson(r, fresh, 'betaTwo'), [
    { path: 'src/beta.ts', line: 1, text: 'export function betaTwo() {}' }
  ])
  const status = await r.run(fresh, ['status', '--json'])
  assert.equal((JSON.parse(status.stdout) as { root: string }).root, fresh)
})

test('files edited, added or deleted in the new worktree are read from it, never taken from the other', async () => {
  const r = repository()
  await indexJson(r, r.repo)
  const fresh = r.addWorktree('fresh')
  writeFileSync(join(fresh, 'src', 'alpha.ts'), 'export function alphaRenamed() {}\n')
  writeFileSync(join(fresh, 'src', 'delta.ts'), 'export function deltaFour() {}\n')
  rmSync(join(fresh, 'src', 'gamma.ts'))

  const summary = await indexJson(r, fresh)

  assert.deepEqual(summary, { indexed: 2, unchanged: 1, removed: 1 })
  assert.deepEqual(await findJson(r, fresh, 'alphaOne'), [])
  assert.deepEqual(await findJson(r, fresh, 'gammaThree'), [])
  assert.equal((await findJson(r, fresh, 'alphaRenamed')).length, 1)
  assert.equal((await findJson(r, fresh, 'deltaFour')).length, 1)
  // The worktree it came from keeps its own files.
  assert.equal((await findJson(r, r.repo, 'alphaOne')).length, 1)
  assert.equal((await findJson(r, r.repo, 'deltaFour')).length, 0)
})

test('a lookup in a worktree with no index yet creates none, so the background build can reuse another', async () => {
  const r = repository()
  await indexJson(r, r.repo)
  const fresh = r.addWorktree('fresh')

  assert.equal((await findJson(r, fresh, 'betaTwo')).length, 1)
  const status = await r.run(fresh, ['status', '--json'])

  assert.equal((JSON.parse(status.stdout) as { exists: boolean }).exists, false)
  assert.deepEqual(await indexJson(r, fresh), { indexed: 0, unchanged: 3, removed: 0 })
})

test('a file touched with its content unchanged is not written again, in a plain folder too', async () => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'orca-sonar-touch-')))
  after(() => {
    rmSync(base, { recursive: true, force: true })
  })
  const root = join(base, 'folder')
  mkdirSync(root)
  writeFileSync(join(root, 'a.ts'), 'export function untouched() {}\n')
  const index = openIndex(join(base, 'index.sqlite'))
  try {
    const workspace = await resolveWorkspace(root)
    await refreshIndex(index, workspace)
    const [before] = index.all('SELECT id FROM files')
    const later = new Date(Date.now() + 60_000)
    utimesSync(join(root, 'a.ts'), later, later)

    const summary = await refreshIndex(index, workspace)

    assert.deepEqual(summary, { indexed: 0, unchanged: 1, removed: 0 })
    assert.deepEqual(index.all('SELECT id FROM files'), [before])
    const [stamp] = index.all('SELECT mtime_ms FROM files')
    assert.equal(stamp?.mtime_ms, later.getTime())
  } finally {
    index.close()
  }
})

async function indexPathOf(r: Repo, cwd: string): Promise<string> {
  const install = await r.run(cwd, ['install', '--json'])
  return (JSON.parse(install.stdout) as { indexPath: string }).indexPath
}

test('an index whose build never finished is not copied: it would hide the files it had not reached', async () => {
  const r = repository()
  await indexJson(r, r.repo)
  const source = openIndex(await indexPathOf(r, r.repo))
  source.run("DELETE FROM meta WHERE key = 'indexed_at'")
  source.close()
  const fresh = r.addWorktree('fresh')

  assert.deepEqual(await indexJson(r, fresh), { indexed: 3, unchanged: 0, removed: 0 })
})

test('an index built before hashes were kept takes them from git on its next update, reading no file', async () => {
  const r = repository()
  await indexJson(r, r.repo)
  const source = openIndex(await indexPathOf(r, r.repo))
  source.run('UPDATE files SET hash = NULL')
  source.run("DELETE FROM meta WHERE key = 'hashes_filled'")
  source.close()

  assert.deepEqual(await indexJson(r, r.repo), { indexed: 0, unchanged: 3, removed: 0 })
  const fresh = r.addWorktree('fresh')
  assert.deepEqual(await indexJson(r, fresh), { indexed: 0, unchanged: 3, removed: 0 })
})

test("the content hash is git's blob id, with CRLF line ends counted as LF as git stores them", () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'orca-sonar-hash-')))
  after(() => {
    rmSync(dir, { recursive: true, force: true })
  })
  const text = 'export const one = 1\nexport const two = 2\n'
  writeFileSync(join(dir, 'lf.ts'), text)

  const gitId = git(dir, ['hash-object', '--no-filters', 'lf.ts']).trim()

  assert.equal(blobHash(Buffer.from(text)), gitId)
  assert.equal(blobHash(Buffer.from(text.replaceAll('\n', '\r\n'))), gitId)
  assert.notEqual(blobHash(Buffer.from(text.replace('two', 'tw0'))), gitId)
})
