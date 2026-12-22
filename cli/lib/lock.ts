import fs from 'bare-fs'
import fsext from 'fs-native-extensions'
import write from './write.ts'

// A lock file, and a note beside it that others can read. The system lets go of
// the lock when its holder stops, however it stops.
export default class Lock {
  file: string

  _fd: number

  constructor(file: string) {
    this.file = file
    this._fd = -1
  }

  // Take it if nobody has it.
  take(): boolean {
    this._open()
    if (fsext.tryLock(this._fd)) return true
    this.release()
    return false
  }

  // Take it once whoever has it is done.
  async wait(): Promise<void> {
    this._open()
    await fsext.waitForLock(this._fd)
  }

  release(): void {
    fs.closeSync(this._fd)
    this._fd = -1
  }

  // Whether someone else has it now.
  held(): boolean {
    if (!this.take()) return true
    this.release()
    return false
  }

  // For the holder to say what it's doing. In a file of its own, replaced
  // whole, so nobody reads half of it.
  write(note: unknown): void {
    write(this.file + '.json', JSON.stringify(note))
  }

  // What the holder, or the last one, said. Null if nothing.
  read(): any {
    try {
      return JSON.parse(fs.readFileSync(this.file + '.json', 'utf8') as string)
    } catch {
      return null
    }
  }

  _open(): void {
    this._fd = fs.openSync(this.file, 'a', 0o600)
  }
}
