import process from 'bare-process'
import b4a from 'b4a'
import type { Terminal } from './link.ts'

// Lines asked for and printed at the terminal, which does the editing itself.
export default class Prompt implements Terminal {
  _input: any
  _typed: string
  _lines: string[]
  _wake: () => void

  constructor() {
    this._input = process.stdin
    this._typed = ''
    this._lines = []
    this._wake = () => {}

    this._input.on('data', (data: Uint8Array) => {
      const lines = (this._typed + b4a.toString(data)).split(/\r?\n/)
      this._typed = lines.pop()!
      this._lines.push(...lines)
      if (this._lines.length > 0) this._wake()
    })
    this._input.on('close', () => this._wake())
  }

  print(text: string): void {
    console.log(text)
  }

  // Nothing more to read counts as an empty line. `fresh`: only what's typed
  // from now on counts, not what was before the question was there to read.
  async question(text: string, opts: { fresh?: boolean } = {}): Promise<string> {
    if (opts.fresh) this._lines = []
    process.stdout.write(text)
    if (this._lines.length === 0 && !this._input.destroyed) {
      await new Promise<void>((resolve) => (this._wake = resolve))
    }
    return this._lines.shift() ?? ''
  }
}
