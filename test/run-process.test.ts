import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createProcessRunner,
  findWindowsCommand,
  windowsInvocation
} from '../src/plugin/run-process.ts'

const run = createProcessRunner(process.platform)
const env = { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT }

test('a program that exits reports its code and output', async () => {
  const result = await run(
    process.execPath,
    ['-e', 'process.stdout.write("out"); process.stderr.write("err"); process.exit(3)'],
    { env, timeoutMs: 10_000 }
  )

  assert.deepEqual(result, { kind: 'exited', code: 3, stdout: 'out', stderr: 'err' })
})

test('a program that is not on PATH is reported as not found', async () => {
  const result = await run('orca-sonar-no-such-program', ['--help'], { env, timeoutMs: 10_000 })

  assert.deepEqual(result, { kind: 'not-found' })
})

test('a program that runs past its timeout is stopped and reported as failed', async () => {
  const result = await run(process.execPath, ['-e', 'setTimeout(() => {}, 10_000)'], {
    env,
    timeoutMs: 200
  })

  if (result.kind !== 'exited') {
    assert.fail('a timed-out program still exits')
  }
  assert.notEqual(result.code, 0)
  assert.match(result.stderr, /timed out/)
})

test('on Windows a command script runs through cmd.exe only with plain arguments', () => {
  assert.deepEqual(
    windowsInvocation('orca', ['worktree', 'list', '--json'], 'C:\\Windows\\cmd.exe'),
    {
      command: 'C:\\Windows\\cmd.exe',
      args: ['/d', '/s', '/c', 'orca', 'worktree', 'list', '--json']
    }
  )
  assert.deepEqual(windowsInvocation('node', ['C:\\p\\bin\\orca-sonar.ts', 'status'], 'cmd.exe'), {
    command: 'node',
    args: ['C:\\p\\bin\\orca-sonar.ts', 'status']
  })
  assert.equal(windowsInvocation('orca', ['a&b'], 'cmd.exe'), null)
})

test('on Windows the command script Orca names by its full path runs through cmd.exe, quoted', () => {
  const launcher = 'C:\\Users\\Ana Ruiz\\AppData\\Roaming\\orca-dev\\cli\\bin\\orca-dev.cmd'

  assert.deepEqual(
    windowsInvocation(launcher, ['worktree', 'list', '--json'], 'C:\\Windows\\cmd.exe'),
    {
      command: 'C:\\Windows\\cmd.exe',
      args: ['/d', '/s', '/c', `""${launcher}" worktree list --json"`],
      verbatim: true
    }
  )
  assert.equal(windowsInvocation(launcher, ['a&b'], 'cmd.exe'), null)
  assert.equal(windowsInvocation('C:\\%TEMP%\\orca-dev.cmd', ['--json'], 'cmd.exe'), null)
  assert.equal(windowsInvocation('C:\\a"b\\orca-dev.cmd', ['--json'], 'cmd.exe'), null)
  assert.equal(windowsInvocation('C:\\!PATH!\\orca-dev.cmd', ['--json'], 'cmd.exe'), null)
})

test(
  'on Windows a command script named by its full path, spaces included, runs with its arguments',
  { skip: process.platform === 'win32' ? false : 'cmd.exe runs only on Windows' },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orca sonar cli & co '))
    try {
      const launcher = join(dir, 'orca-dev.cmd')
      writeFileSync(launcher, '@echo off\r\necho ran %*\r\n')

      const result = await createProcessRunner('win32')(launcher, ['worktree', 'list', '--json'], {
        env: { ...env, COMSPEC: process.env.COMSPEC },
        timeoutMs: 10_000
      })

      assert.deepEqual(result, {
        kind: 'exited',
        code: 0,
        stdout: 'ran worktree list --json\r\n',
        stderr: ''
      })
      assert.deepEqual(
        await createProcessRunner('win32')(join(dir, 'missing.cmd'), ['--json'], {
          env: { ...env, COMSPEC: process.env.COMSPEC },
          timeoutMs: 10_000
        }),
        { kind: 'not-found' }
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
)

test('input is written to the program on standard input', async () => {
  const result = await run(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], {
    env,
    timeoutMs: 10_000,
    input: 'one\ntwo\n'
  })

  assert.deepEqual(result, { kind: 'exited', code: 0, stdout: 'one\ntwo\n', stderr: '' })
})

test('on Windows a command is looked up on PATH with PATHEXT, so a missing one is not found in any language', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-sonar-path-'))
  try {
    writeFileSync(join(dir, 'orca.CMD'), '@echo off\r\n')
    const env = { PATH: `C:\\nothing-here;${dir}`, PATHEXT: '.COM;.EXE;.BAT;.CMD' }

    assert.equal(findWindowsCommand('orca', env), join(dir, 'orca.CMD'))
    assert.equal(findWindowsCommand('orca-sonar-no-such-program', env), null)
    assert.equal(findWindowsCommand('orca', { PATH: dir }), join(dir, 'orca.CMD'))
    assert.equal(findWindowsCommand(join(dir, 'orca.CMD'), { PATH: '' }), join(dir, 'orca.CMD'))
    assert.equal(findWindowsCommand(join(dir, 'missing.cmd'), env), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
