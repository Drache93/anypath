import b4a from 'b4a'
import { spawn } from 'bare-subprocess'

// Read no more than this of what a program says.
const MOST = 64 * 1024
// How long a program told to stop may take before it's made to.
const GRACE = 5000
// How long to wait for the last of the output after it stopped: something it
// left running can hold it open for good.
const LAST = 500

export interface Ran {
  // Null if it was stopped, or never started.
  code: number | null
  output: string
  why: 'ended' | 'timeout' | 'missing'
}

// Run a program with these arguments, no shell, and give back what it said.
export function run(argv: string[], timeout: number): Promise<Ran> {
  return new Promise((resolve) => {
    const chunks: Uint8Array[] = []
    let size = 0
    let late = false
    let kill: any = null

    let child: any
    try {
      child = spawn(argv[0], argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (err: any) {
      resolve({ code: null, output: err.message, why: 'missing' })
      return
    }

    let open = 2
    let ended = false
    let last: any = null
    const finish = () => {
      clearTimeout(last)
      for (const stream of [child.stdout, child.stderr]) stream.destroy()
      const output = b4a.toString(b4a.concat(chunks)).trim()
      resolve({ code: late ? null : child.exitCode, output, why: late ? 'timeout' : 'ended' })
    }
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', (data: Uint8Array) => {
        if (size < MOST) chunks.push(data)
        size += data.byteLength
      })
      stream.on('error', () => {})
      stream.on('end', () => {
        if (--open === 0 && ended) finish()
      })
    }
    child.on('error', () => {})
    child.on('exit', () => {
      clearTimeout(timer)
      clearTimeout(kill)
      ended = true
      if (open === 0) finish()
      else last = setTimeout(finish, LAST)
    })
    const timer = setTimeout(() => {
      late = true
      child.kill('SIGTERM')
      kill = setTimeout(() => child.kill('SIGKILL'), GRACE)
    }, timeout)
  })
}
