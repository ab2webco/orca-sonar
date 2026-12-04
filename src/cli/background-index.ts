import { spawn, type SpawnOptions } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ENTRY = fileURLToPath(new URL('../../bin/orca-sonar.ts', import.meta.url))

export interface BackgroundSpawn {
  readonly command: string
  readonly args: readonly string[]
  readonly options: SpawnOptions
}

/**
 * How a lookup starts `index --background`: detached so it outlives the
 * lookup, with no console window on Windows and no stdio held open, so the
 * agent that ran the lookup never waits for it.
 */
export function backgroundIndexSpawn(
  root: string,
  env: NodeJS.ProcessEnv,
  execPath: string = process.execPath
): BackgroundSpawn {
  // Not a warm-up: the owner's warm-up switch is for new worktrees, not for lookups.
  const rest = { ...env }
  delete rest.ORCA_SONAR_WARMUP
  return {
    command: execPath,
    args: [ENTRY, 'index', '--background', '--root', root],
    options: { detached: true, stdio: 'ignore', windowsHide: true, env: rest }
  }
}

export function startBackgroundIndex(root: string): void {
  const { command, args, options } = backgroundIndexSpawn(root, process.env)
  const child = spawn(command, [...args], options)
  child.on('error', () => {
    // A failed start leaves the index as it is; the next lookup asks again.
  })
  child.unref()
}
