/** Exact recorded shell-command path translation; execution and reported outcomes remain real. */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-shell'

export const name = 'snapshot-shell-path'
export const inject = ['shell']

/**
 * Resolve the installed Git Bash for recorded Bash calls on Windows.
 * @returns The directory to prepend to the replay process path, or undefined on other platforms.
 */
export function snapshotGitBashDirectory(): string | undefined {
  if (process.platform !== 'win32') return undefined
  const git = spawnSync('git', ['--exec-path'], { encoding: 'utf8', windowsHide: true })
  if (git.status !== 0) throw new Error('Recorded Bash snapshots require Git for Windows')
  const directory = resolve(git.stdout.trim(), '../../../bin')
  if (!existsSync(join(directory, 'bash.exe'))) throw new Error('Recorded Bash snapshots require Git Bash')
  return directory
}

/** One recorded command and its isolated live filesystem target. */
export interface Config {
  command: string
  recordedPath: string
  livePath: string
}

/**
 * Translate one exact fixture command after tool logging and approval.
 * @param ctx - profile context with its real shell executor.
 * @param config - recorded command/path and allocated live target.
 */
export function apply(ctx: Context, config: Config): void {
  const shell = ctx.shell
  // oxlint-disable-next-line typescript/unbound-method -- preserve method identity for restoration; calls bind the receiver.
  const execute = shell.execute
  ctx.effect(() => {
    shell.execute = spec => execute.call(shell, spec.command === config.command
      ? { ...spec, command: spec.command.replaceAll(config.recordedPath, "'" + config.livePath.replaceAll("'", "'\"'\"'") + "'") }
      : spec)
    return () => { shell.execute = execute }
  })
}
