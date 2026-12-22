import fs from 'bare-fs'
import path from 'bare-path'
import process from 'bare-process'
import b4a from 'b4a'

// Write a file only its user can read: whole or not at all, and there to
// stay even if the power goes right after.
export default function write(file: string, text: string): void {
  const next = file + '.' + process.pid + '.new'
  const fd = fs.openSync(next, 'w', 0o600)
  try {
    fs.writeSync(fd, b4a.from(text))
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  fs.renameSync(next, file)
  // The new name too, or the old file could come back.
  const folder = fs.openSync(path.dirname(file), 'r')
  try {
    fs.fsyncSync(folder)
  } finally {
    fs.closeSync(folder)
  }
}
