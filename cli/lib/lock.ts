import fs from 'bare-fs'
import b4a from 'b4a'
import fsext from 'fs-native-extensions'

// A lock file with a note in it that others can read. The system lets go of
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

  // For the holder to say what it's doing.
  write(note: unknown): void {
    const text = b4a.from(JSON.stringify(note))
    fs.ftruncateSync(this._fd, 0)
    fs.writeSync(this._fd, text, 0, text.byteLength, 0)
  }

  // What the holder, or the last one, said. Null if nothing, or halfway
  // through saying it.
  read(): any {
    try {
      return JSON.parse(fs.readFileSync(this.file, 'utf8') as string)
    } catch {
      return null
    }
  }

  _open(): void {
    // Not `w`, which would wipe the holder's note.
    this._fd = fs.openSync(this.file, fs.constants.O_RDWR | fs.constants.O_CREAT, 0o600)
  }
}
