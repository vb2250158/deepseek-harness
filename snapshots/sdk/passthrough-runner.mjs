/** Forward the sandbox command for SDK replay without a platform backend. */
import { spawn } from 'node:child_process'
import { SUBPROCESS_CONTROL_ENV, SUBPROCESS_CONTROL_FD } from '../../packages/subprocess/subprocess/src/control.ts'
const separator = process.argv.indexOf('--', 2)
if (separator < 0 || separator + 1 === process.argv.length) {
  throw new Error('sdk-snapshot-runner: profile rejected: missing command')
}
const [command, ...args] = process.argv.slice(separator + 1)
// 'inherit' alone forwards only stdin, stdout and stderr. A controlled Node worker also needs its duplex pipe.
const stdio = ['inherit', 'inherit', 'inherit']
if (process.env[SUBPROCESS_CONTROL_ENV] === 'pipe') {
  while (stdio.length < SUBPROCESS_CONTROL_FD) stdio.push('ignore')
  stdio.push(SUBPROCESS_CONTROL_FD)
}
const child = spawn(command, args, { stdio, windowsHide: true })
child.once('error', error => { console.error(error); process.exitCode = 1 })
child.once('exit', code => { process.exitCode = code ?? 1 })
