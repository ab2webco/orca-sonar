import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, test } from 'node:test'
import { runCli, type CliContext } from '../src/cli/run.ts'
import { blobHash } from '../src/core/content-hash.ts'
import { replaceFile } from '../src/core/index-files.ts'
import { openIndex, type IndexStore } from '../src/core/index-store.ts'
import { refreshIndex } from '../src/core/refresh-index.ts'
import { tryRefreshLock } from '../src/core/refresh-lock.ts'
import { indexPaths, storeHasRoot, type IndexPaths } from '../src/core/workspace-index.ts'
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
  readonly userData: string
  /** Roots a lookup asked to update in the background. */
  readonly started: string[]
  /** Closed before the folder is removed: Windows will not delete an open file. */
  readonly open: IndexStore[]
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
  const open: IndexStore[] = []
  after(() => {
    for (const index of open) {
      index.close()
    }
    for (const path of worktrees.filter((path) => existsSync(path))) {
      git(repo, ['worktree', 'remove', '--force', path])
    }
    rmSync(base, { recursive: true, force: true })
  })
  const started: string[] = []
  const run = async (cwd: string, args: readonly string[]): Promise<Captured> => {
    let stdout = ''
    let stderr = ''
    const context: CliContext = {
      env: { ORCA_USER_DATA_PATH: userData },
      platform: process.platform,
      home: base,
      cwd,
      systemLocale: 'en-US',
      startBackgroundIndex: (root) => {
        started.push(root)
      },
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
  return { base, repo, run, addWorktree, userData, started, open }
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

  assert.deepEqual(summary, { indexed: 2, unchanged: 1, removed: 0 })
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

async function storeOf(r: Repo, cwd: string): Promise<{ paths: IndexPaths; index: IndexStore }> {
  const paths = indexPaths(r.userData, await resolveWorkspace(cwd))
  const index = openIndex(paths.store, paths.rootKey)
  r.open.push(index)
  return { paths, index }
}

function count(index: IndexStore, sql: string): number {
  return Number(index.all(sql)[0]?.n ?? 0)
}

test('worktrees of one repository share one store, and content they all hold is kept once', async () => {
  const r = repository()
  await indexJson(r, r.repo)
  const worktrees = [r.addWorktree('second'), r.addWorktree('third')]
  for (const path of worktrees) {
    await indexJson(r, path)
  }
  const { index } = await storeOf(r, r.repo)

  assert.equal(count(index, 'SELECT COUNT(*) AS n FROM blobs'), 3)
  assert.equal(count(index, 'SELECT COUNT(*) AS n FROM paths'), 9)
  assert.equal(
    count(index, "SELECT COUNT(*) AS n FROM lines_fts WHERE lines_fts MATCH 'betaTwo'"),
    1
  )
  for (const path of worktrees) {
    assert.deepEqual(await findJson(r, path, 'betaTwo'), [
      { path: 'src/beta.ts', line: 1, text: 'export function betaTwo() {}' }
    ])
  }
})

test('content leaves the store only when no worktree holds it any longer', async () => {
  const r = repository()
  await indexJson(r, r.repo)
  const fresh = r.addWorktree('fresh')
  await indexJson(r, fresh)
  const { index } = await storeOf(r, r.repo)
  const betaLines = "SELECT COUNT(*) AS n FROM lines_fts WHERE lines_fts MATCH 'betaTwo'"

  rmSync(join(fresh, 'src', 'beta.ts'))
  await indexJson(r, fresh)
  assert.equal(count(index, betaLines), 1)
  assert.deepEqual(await findJson(r, fresh, 'betaTwo'), [])
  assert.equal((await findJson(r, r.repo, 'betaTwo')).length, 1)

  rmSync(join(r.repo, 'src', 'beta.ts'))
  await indexJson(r, r.repo)
  assert.equal(count(index, betaLines), 0)
  assert.equal(count(index, 'SELECT COUNT(*) AS n FROM blobs'), 2)
})

test('a worktree whose first build has not finished is not read from the store: lookups search its files', async () => {
  const r = repository()
  await indexJson(r, r.repo)
  const fresh = r.addWorktree('fresh')
  writeFileSync(join(fresh, 'src', 'alpha.ts'), 'export function alphaEdited() {}\n')
  const { paths, index } = await storeOf(r, fresh)
  // A build killed after one batch: paths committed, no "indexed at" for this worktree.
  replaceFile(index, { path: 'src/alpha.ts', mtimeMs: 1, size: 1, hash: 'stale' }, ['alphaOne'], [])

  const result = await r.run(fresh, ['find', 'alphaOne', '--json'])

  assert.equal(storeHasRoot(paths), false)
  const parsed = JSON.parse(result.stdout) as { results: unknown[]; freshness: { reason?: string } }
  assert.deepEqual(parsed.results, [])
  assert.equal(parsed.freshness.reason, 'no-index')
  assert.equal((await findJson(r, fresh, 'alphaEdited')).length, 1)
})

test('a background update in one worktree while another holds the store skips, and the next lookup asks again', async () => {
  const r = repository()
  await indexJson(r, r.repo)
  const fresh = r.addWorktree('fresh')
  const { paths } = await storeOf(r, fresh)
  const lock = tryRefreshLock(paths.store)
  assert.ok(lock)
  try {
    const background = await r.run(fresh, ['index', '--background', '--json'])
    assert.equal((JSON.parse(background.stdout) as { skipped: string }).skipped, 'busy')

    assert.equal((await findJson(r, fresh, 'betaTwo')).length, 1)
    assert.deepEqual(r.started, [fresh])
  } finally {
    lock.release()
  }
  assert.equal(storeHasRoot(paths), false)
})

/** An index file as Sonar wrote one per worktree before the store, holding one file. */
function legacyIndex(path: string, file: string, line: string): void {
  mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  const stats = statSync(file)
  db.exec(`
    CREATE TABLE files (id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, mtime_ms REAL NOT NULL,
      size INTEGER NOT NULL, hash TEXT);
    CREATE VIRTUAL TABLE lines_fts USING fts5(text, tokenize = "unicode61 tokenchars '_'", columnsize = 0);
    CREATE TABLE symbols (id INTEGER PRIMARY KEY, file_id INTEGER NOT NULL, name TEXT NOT NULL,
      kind TEXT NOT NULL, line INTEGER NOT NULL);
    CREATE VIRTUAL TABLE symbols_fts USING fts5(name, tokenize = "unicode61 tokenchars '_'");
    CREATE TABLE skipped_files (path TEXT PRIMARY KEY, mtime_ms REAL NOT NULL, size INTEGER NOT NULL);
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    PRAGMA user_version = 5;`)
  db.prepare('INSERT INTO files (id, path, mtime_ms, size) VALUES (1, ?, ?, ?)').run(
    'src/beta.ts',
    stats.mtimeMs,
    stats.size
  )
  db.prepare('INSERT INTO lines_fts (rowid, text) VALUES (?, ?)').run(2 ** 21 + 1, line)
  db.prepare("INSERT INTO meta (key, value) VALUES ('indexed_at', '2026-12-01T00:00:00Z')").run()
  db.close()
}

test("a worktree's old index file answers until the store has the worktree, then goes, under its own lock", async () => {
  const r = repository()
  const { paths } = await storeOf(r, r.repo)
  legacyIndex(
    paths.legacy,
    join(r.repo, 'src', 'beta.ts'),
    'export function betaTwo() {} // legacy'
  )
  assert.deepEqual(await findJson(r, r.repo, 'legacy'), [
    { path: 'src/beta.ts', line: 1, text: 'export function betaTwo() {} // legacy' }
  ])

  // Another process holds the old file: the build still succeeds and leaves it for later.
  const held = tryRefreshLock(paths.legacy)
  assert.ok(held)
  try {
    assert.equal((await indexJson(r, r.repo)).indexed, 3)
  } finally {
    held.release()
  }
  assert.equal(existsSync(paths.legacy), true)
  assert.deepEqual(await findJson(r, r.repo, 'legacy'), [])

  await indexJson(r, r.repo)
  assert.equal(existsSync(paths.legacy), false)
})

test('the same content at paths with different symbol rules yields each path its own symbols', async () => {
  const r = repository()
  const text = 'export function sharedScript() {}\ndef shared_python():\n'
  for (const path of ['src/same.py', 'src/same.ts', 'notes.md']) {
    writeFileSync(join(r.repo, path), text)
  }
  git(r.repo, ['add', '.'])
  git(r.repo, ['commit', '--quiet', '-m', 'same content'])
  await indexJson(r, r.repo)
  const other = r.addWorktree('other')
  await indexJson(r, other)
  const symbols = async (cwd: string, name: string): Promise<unknown[]> => {
    const result = await r.run(cwd, ['symbol', name, '--json'])
    assert.equal(result.code, 0, result.stderr)
    return (JSON.parse(result.stdout) as { results: { path: string }[] }).results.map((s) => s.path)
  }

  for (const cwd of [r.repo, other]) {
    assert.deepEqual(await symbols(cwd, 'sharedScript'), ['src/same.ts'])
    assert.deepEqual(await symbols(cwd, 'shared_python'), ['src/same.py'])
  }
})

test('prune drops a removed worktree from the store and the content only it held, keeping the rest', async () => {
  const r = repository()
  await indexJson(r, r.repo)
  const gone = r.addWorktree('gone')
  writeFileSync(join(gone, 'src/only-here.ts'), 'export function onlyHere() {}\n')
  await indexJson(r, gone)
  git(r.repo, ['worktree', 'remove', '--force', gone])

  const result = await r.run(r.repo, ['prune', '--json'])

  assert.equal(result.code, 0, result.stderr)
  const { removed } = JSON.parse(result.stdout) as { removed: { root: string }[] }
  assert.deepEqual(
    removed.map((entry) => entry.root),
    [gone]
  )
  const { index } = await storeOf(r, r.repo)
  assert.equal(count(index, 'SELECT COUNT(*) AS n FROM paths'), 3)
  assert.equal(count(index, 'SELECT COUNT(*) AS n FROM blobs'), 3)
  assert.equal(count(index, "SELECT COUNT(*) AS n FROM root_meta WHERE value = '" + gone + "'"), 0)
  assert.equal(
    count(index, "SELECT COUNT(*) AS n FROM lines_fts WHERE lines_fts MATCH 'onlyHere'"),
    0
  )
  assert.deepEqual(await findJson(r, r.repo, 'betaTwo'), [
    { path: 'src/beta.ts', line: 1, text: 'export function betaTwo() {}' }
  ])
})

test("status gives each worktree its share of the store and the store's size once", async () => {
  const r = repository()
  await indexJson(r, r.repo)
  const second = r.addWorktree('second')
  await indexJson(r, second)
  const status = async (cwd: string): Promise<{ sizeBytes: number; storeBytes: number }> =>
    JSON.parse((await r.run(cwd, ['status', '--json'])).stdout) as {
      sizeBytes: number
      storeBytes: number
    }

  const [first, other] = [await status(r.repo), await status(second)]

  assert.ok(first.storeBytes > 0)
  assert.equal(other.storeBytes, first.storeBytes)
  assert.equal(first.sizeBytes, Math.round(first.storeBytes / 2))
  assert.equal(other.sizeBytes, first.sizeBytes)
})

test('usage counts every worktree the store holds', async () => {
  const r = repository()
  await indexJson(r, r.repo)
  await indexJson(r, r.addWorktree('second'))
  await indexJson(r, r.addWorktree('third'))

  const usage = JSON.parse((await r.run(r.repo, ['usage', '--json'])).stdout) as {
    workspacesIndexed: number
  }

  assert.equal(usage.workspacesIndexed, 3)
})

test('a worktree whose first build was stopped and whose folder is gone is pruned from the store', async () => {
  const r = repository()
  await indexJson(r, r.repo)
  const gone = r.addWorktree('stopped')
  writeFileSync(join(gone, 'src/only-here.ts'), 'export function onlyHere() {}\n')
  const { index } = await storeOf(r, gone)
  // Killed right after its first batch committed: paths written, no "indexed at".
  let depth = 0
  const killed: IndexStore = {
    ...index,
    transaction: (work) => {
      depth++
      try {
        index.transaction(work)
      } finally {
        depth--
      }
      if (depth === 0) {
        throw new Error('killed')
      }
    }
  }
  await assert.rejects(refreshIndex(killed, await resolveWorkspace(gone)), /killed/)
  assert.equal(count(index, 'SELECT COUNT(*) AS n FROM paths'), 7)
  git(r.repo, ['worktree', 'remove', '--force', gone])

  assert.equal((await r.run(r.repo, ['prune', '--json'])).code, 0)

  assert.equal(count(index, 'SELECT COUNT(*) AS n FROM paths'), 3)
  assert.equal(count(index, 'SELECT COUNT(*) AS n FROM blobs'), 3)
  assert.equal(
    count(index, "SELECT COUNT(*) AS n FROM lines_fts WHERE lines_fts MATCH 'onlyHere'"),
    0
  )
})
