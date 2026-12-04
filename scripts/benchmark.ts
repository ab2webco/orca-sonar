// Times Sonar against git grep on a real repository, in throwaway worktrees and a throwaway
// userData, so neither the caller's tree nor their indexes are touched.
//
//   node scripts/benchmark.ts --repo <git repository> [--find "words"] [--symbol Name]
//                             [--runs 5] [--edits 20] [--cli <bin/orca-sonar.ts>]
//
// Prints a Markdown table. Each figure is the median wall time of whole processes, node start
// included, because that is what an agent waits for.
import { execFileSync, spawnSync } from 'node:child_process'
import { appendFileSync, mkdtempSync, realpathSync, rmSync, statSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const { values } = parseArgs({
  options: {
    repo: { type: 'string' },
    find: { type: 'string', default: 'refresh index' },
    symbol: { type: 'string', default: 'refreshIndex' },
    runs: { type: 'string', default: '5' },
    edits: { type: 'string', default: '20' },
    cli: {
      type: 'string',
      default: join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'orca-sonar.ts')
    }
  }
})
if (values.repo === undefined) {
  process.stderr.write('usage: node scripts/benchmark.ts --repo <git repository> [options]\n')
  process.exit(2)
}
const repo = resolve(values.repo)
const runs = Number(values.runs)
const edits = Number(values.edits)
const cli = resolve(values.cli)
const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'orca-sonar-bench-')))
const userData = join(base, 'user-data')
const env = { ...process.env, ORCA_USER_DATA_PATH: userData, ORCA_SONAR_WARMUP: '' }

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 256 * 1024 * 1024
  })
}

/** Wall time of one process in milliseconds; throws when it fails. */
function timed(command: string, args: readonly string[], cwd: string): number {
  const started = performance.now()
  const result = spawnSync(command, [...args], {
    cwd,
    env,
    windowsHide: true,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024
  })
  const elapsed = performance.now() - started
  // git grep exits 1 when nothing matches, which is still an answer.
  if (result.status !== 0 && !(command === 'git' && result.status === 1)) {
    throw new Error(`${command} ${args.join(' ')} failed: ${result.stderr}`)
  }
  return elapsed
}

function median(samples: readonly number[]): number {
  const sorted = [...samples].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)] ?? 0
}

function repeat(times: number, sample: () => number): number {
  return median(Array.from({ length: times }, sample))
}

const findWords = values.find.split(/\s+/).filter((word) => word.length > 0)
const sonarFind = (cwd: string): number => timed('node', [cli, 'find', ...findWords], cwd)
const sonarSymbol = (cwd: string): number => timed('node', [cli, 'symbol', values.symbol], cwd)
const grepFind = (cwd: string): number =>
  timed(
    'git',
    [
      'grep',
      '-n',
      '-I',
      '-i',
      '-w',
      ...findWords.flatMap((word, n) => (n === 0 ? ['-e', word] : ['--and', '-e', word]))
    ],
    cwd
  )
const grepSymbol = (cwd: string): number =>
  timed('git', ['grep', '-n', '-I', '-w', '-e', values.symbol], cwd)

function indexBytes(): number {
  let total = 0
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(path)
      } else if (/\.sqlite(-wal|-shm)?$/.test(entry.name) && !entry.name.startsWith('usage')) {
        total += statSync(path).size
      }
    }
  }
  walk(userData)
  return total
}

/** Background updates a lookup started hold a lock file; wait them out before measuring or cleaning up. */
function settle(timeoutMs = 15 * 60_000): number {
  const started = performance.now()
  const busy = (dir: string): boolean =>
    readdirSync(dir, { withFileTypes: true }).some((entry) =>
      entry.isDirectory() ? busy(join(dir, entry.name)) : entry.name.endsWith('.lock')
    )
  // A just-spawned update may not have taken its lock yet.
  spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 1000)'])
  while (busy(userData) && performance.now() - started < timeoutMs) {
    spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 500)'])
  }
  return performance.now() - started
}

function addWorktree(name: string): string {
  const path = join(base, name)
  git(repo, ['worktree', 'add', '--quiet', '--detach', path, 'HEAD'])
  return path
}

const rows: string[][] = []
const row = (scenario: string, sonar: number, grep: number | null): void => {
  rows.push([
    scenario,
    `${(sonar / 1000).toFixed(2)} s`,
    grep === null ? '' : `${(grep / 1000).toFixed(2)} s`
  ])
}

try {
  const files = git(repo, ['ls-files'])
    .split('\n')
    .filter((line) => line.length > 0)
  const first = addWorktree('first')

  row('full build (`index`)', timed('node', [cli, 'index'], first), null)
  row(
    `warm \`find ${values.find}\``,
    repeat(runs, () => sonarFind(first)),
    repeat(runs, () => grepFind(first))
  )
  row(
    `warm \`symbol ${values.symbol}\``,
    repeat(runs, () => sonarSymbol(first)),
    repeat(runs, () => grepSymbol(first))
  )

  const edited = files.filter((path) => /\.(ts|tsx|js|py|md)$/.test(path)).slice(0, edits)
  row(
    `\`find\` right after editing ${String(edited.length)} files`,
    repeat(runs, () => {
      settle()
      for (const path of edited) {
        appendFileSync(
          join(first, ...path.split('/')),
          `\n// sonar benchmark ${String(Math.random())}\n`
        )
      }
      return sonarFind(first)
    }),
    repeat(runs, () => grepFind(first))
  )

  settle()
  const fresh = addWorktree('fresh')
  row('first `find` in a new worktree of the indexed repo', sonarFind(fresh), grepFind(fresh))
  row('second `find` in that worktree', sonarFind(fresh), null)
  const built = settle()
  row(
    `\`find\` there once the background update finished (${(built / 1000).toFixed(0)} s later)`,
    sonarFind(fresh),
    null
  )

  const megabytes = (indexBytes() / 1024 / 1024).toFixed(0)
  process.stdout.write(
    [
      `Repository: ${String(files.length)} tracked files; ${String(runs)} runs per median.`,
      '',
      '| Scenario | Sonar | git grep |',
      '| --- | ---: | ---: |',
      ...rows.map((cells) => `| ${cells.join(' | ')} |`),
      '',
      `Indexes on disk for both worktrees: ${megabytes} MB`,
      ''
    ].join('\n')
  )
} finally {
  settle()
  for (const name of ['first', 'fresh']) {
    spawnSync('git', ['worktree', 'remove', '--force', join(base, name)], {
      cwd: repo,
      windowsHide: true
    })
  }
  rmSync(base, { recursive: true, force: true })
}
