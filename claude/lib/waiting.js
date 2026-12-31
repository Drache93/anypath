import fs from 'fs'
import path from 'path'

// A timer older than this isn't its process's any more, whatever has its pid.
const STALE = 2 * 60 * 60_000
// A said nudge's words, beside the keys of what it was about.
const TEXT = 'text'

// What one chat is waiting for, as files in a folder of its own: hooks run as
// separate processes, often at once, and each file is written by one of them.
export default class Waiting {
  constructor(dir) {
    this.dir = dir
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  }

  add(key, text) {
    fs.writeFileSync(this._file('wait-' + key), text, { mode: 0o600 })
  }

  // Answered, whether it was said yet or not.
  drop(key) {
    fs.rmSync(this._file('wait-' + key), { force: true })
    this.settle((name) => name === key)
  }

  // Answered, before it was said.
  clear(match) {
    for (const key of this._keys()) {
      if (match(key)) fs.rmSync(this._file('wait-' + key), { force: true })
    }
  }

  // Said at `time`, as `ref`: kept until all it was about is answered. What was answered
  // while it was on its way counts, and what's asked anew under the same key
  // still waits.
  said(ref, text, left, time) {
    const dir = this._file('new-' + ref)
    fs.mkdirSync(dir, { mode: 0o700 })
    fs.writeFileSync(path.join(dir, TEXT), text, { mode: 0o600 })
    fs.utimesSync(path.join(dir, TEXT), time / 1000, time / 1000)
    for (const { key } of left) fs.writeFileSync(path.join(dir, 'key-' + key), '')
    // Whole at once, for whoever looks meanwhile.
    fs.renameSync(dir, this._file('said-' + ref))
    const answered = new Set()
    for (const { key, at } of left) {
      const file = this._file('wait-' + key)
      try {
        if (fs.statSync(file).mtimeMs === at) fs.unlinkSync(file)
      } catch {
        answered.add(key)
      }
    }
    if (answered.size > 0) this._settle('said-' + ref, (key) => answered.has(key))
  }

  // What was said about these keys is answered, if said before `before`.
  settle(match, before = Infinity) {
    for (const name of this._named('said-')) this._settle(name, match, before)
  }

  // The nudges answered and not ticked yet, for this process to: { ref, text }.
  // They're kept until `ticked`, should it die meanwhile.
  answered() {
    const mine = []
    for (const name of this._named('done-')) {
      const dir = this._file(name)
      if (!take(path.join(dir, 'pid'))) continue
      try {
        mine.push({ ref: name.slice(5), text: fs.readFileSync(path.join(dir, TEXT), 'utf8') })
      } catch {} // ticked meanwhile
    }
    return mine
  }

  // Ticked, or left for a later hook to.
  ticked(ref, sent) {
    const dir = this._file('done-' + ref)
    if (!sent) return fs.rmSync(path.join(dir, 'pid'), { force: true })
    // Out of sight first: another hook may be looking in it.
    const gone = this._file('gone-' + ref)
    fs.renameSync(dir, gone)
    fs.rmSync(gone, { recursive: true, force: true })
  }

  _settle(name, match, before = Infinity) {
    const dir = this._file(name)
    const keys = () => fs.readdirSync(dir).filter((file) => file.startsWith('key-'))
    try {
      if (fs.statSync(path.join(dir, TEXT)).mtimeMs >= before) return
      for (const file of keys()) {
        if (match(file.slice(4))) fs.rmSync(path.join(dir, file), { force: true })
      }
      // Looked at again: another hook may have answered the rest just now.
      if (keys().length === 0) fs.renameSync(dir, this._file('done-' + name.slice(5)))
    } catch {} // another hook has it
  }

  _named(start) {
    return fs.readdirSync(this.dir).filter((name) => name.startsWith(start))
  }

  // What's waited for, oldest first.
  all() {
    const found = []
    for (const key of this._keys()) {
      try {
        const file = this._file('wait-' + key)
        found.push({ key, at: fs.statSync(file).mtimeMs, text: fs.readFileSync(file, 'utf8') })
      } catch {} // answered meanwhile
    }
    return found.sort((a, b) => a.at - b.at)
  }

  // Whether this process is the one to nudge: false while another is about to.
  // One that died (the computer slept, or was restarted) is taken over.
  claim() {
    return take(this._file('timer'))
  }

  release() {
    fs.rmSync(this._file('timer'), { force: true })
  }

  // Which chat this is, as far as its messages have said.
  get place() {
    try {
      return JSON.parse(fs.readFileSync(this._file('place.json'), 'utf8'))
    } catch {
      return {}
    }
  }

  set place(place) {
    fs.writeFileSync(this._file('place.json'), JSON.stringify(place), { mode: 0o600 })
  }

  log(line) {
    fs.appendFileSync(this._file('log'), new Date().toISOString() + ' ' + line + '\n')
  }

  _keys() {
    return this._named('wait-').map((name) => name.slice(5))
  }

  _file(name) {
    return path.join(this.dir, name)
  }
}

// Whether `file` is now this process's: not while another's that runs.
function take(file) {
  try {
    const old = Date.now() - fs.statSync(file).mtimeMs > STALE
    if (old || !alive(Number(fs.readFileSync(file, 'utf8')))) fs.rmSync(file, { force: true })
  } catch {} // none
  try {
    fs.writeFileSync(file, String(process.pid), { flag: 'wx' })
    return true
  } catch {
    return false
  }
}

function alive(pid) {
  // Taken a moment ago, and not written yet.
  if (pid === 0) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err.code === 'EPERM'
  }
}
