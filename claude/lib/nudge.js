import crypto from 'crypto'
import { prefix } from 'anypath/replies'
import { byPerson, describe, lastSaid, link, passedOn, readPlace } from './place.js'

// Long enough that someone already looking at the chat has answered.
const WAIT = 60_000
// Tried again after these, while the chat still waits.
const RETRIES = [15, 60, 180, 600, 1800, 3600].map((seconds) => seconds * 1000)
// A prompt that no tool's own is known for.
const PROMPT = 'prompt'
const CARD = 'card'

const QUESTION = 'AskUserQuestion'
const DECISION = 'mcp__hearthbot__request_decision'
const MESSAGE = 'mcp__hearthbot__post_message'
const RENAME = 'mcp__hearthbot__rename_thread'
const CHECKLIST = 'mcp__hearthbot__update_progress_checklist'
const CLOSE = 'mcp__hearthbot__close_decision'
const RESOLVE = 'mcp__hearthbot__set_thread_resolved'
// Who a nudge is from, as its tick quotes it: the contact's name in ekho.
const NAME = 'Claude'

// One hook event. What the chat waits for is noted, crossed off once it's
// answered, and if any is left after a while, `send` is given one message. Once
// all that one was about is answered, it gets a tick: `send` is given that with
// the message's `ref`. It resolves to { failed, ref }: null once it's sent, else
// why not, and the name it goes by.
export default async function nudge(event, waiting, send, opts = {}) {
  const { env = process.env, wait = WAIT, retries = RETRIES } = opts
  const more = note(event, waiting)
  // Beside the rest: what still waits isn't held up by one that won't go.
  const ticks = []
  // One that fails never ends the wait.
  const failed = (err) => waiting.log('tick ' + err.stack)
  const tick = () => ticks.push(tickAll(waiting, send, retries).catch(failed))
  tick()
  // Again after letting go: what came just before that found the timer taken.
  while (more && waiting.all().length > 0 && waiting.claim()) {
    try {
      if (!(await watch(event.cwd, waiting, send, tick, env, wait, [...retries]))) break
    } finally {
      waiting.release()
    }
  }
  await Promise.all(ticks)
}

async function tickAll(waiting, send, retries) {
  await Promise.all(
    waiting.answered().map(async ({ ref, text }) => {
      const pauses = [...retries]
      while (true) {
        const { failed } = await send(prefix(NAME, text) + '✅', ref)
        waiting.log('tick ' + (failed ?? 'sent'))
        if (failed === null || pauses.length === 0) return waiting.ticked(ref, failed === null)
        await sleep(pauses.shift())
      }
    })
  )
}

// Until nothing is left to wait for, or false if it couldn't be sent.
async function watch(cwd, waiting, send, tick, env, wait, pauses) {
  while (true) {
    const left = waiting.all()
    if (left.length === 0) return true
    // Each gets its own while, from when it was asked.
    const early = left[0].at + wait - Date.now()
    if (early > 0) {
      await sleep(early)
      continue
    }
    const text = words(left, waiting.place, cwd, env)
    const time = Date.now()
    const { failed, ref } = await send(text)
    waiting.log(failed ?? 'sent')
    if (failed === null) {
      waiting.said(ref, text, left, time)
      // Answered while it was on its way.
      tick()
    } else {
      if (pauses.length === 0) return false
      await sleep(pauses.shift())
    }
  }
}

// Whether there's something new to wait for.
function note(event, waiting) {
  const { tool_name: tool, tool_input: input } = event
  switch (event.hook_event_name) {
    case 'UserPromptSubmit': {
      const place = { ...waiting.place, ...readPlace(event.prompt) }
      const said = lastSaid(event.prompt, place)
      if (said !== null) place.said = line(said, 60)
      waiting.place = place
      if (byPerson(event.prompt, waiting.place)) {
        // Not what a tool asks to do: that's still open until it's over.
        waiting.clear(byWords)
        waiting.settle(byWords)
      } else {
        // Answered in the project's chat, most likely. What wasn't said yet
        // still waits, in case it was about something else.
        waiting.settle(byWords, passedOn(event.prompt))
      }
      return false
    }

    // Asked now; the notification says once it has waited a few seconds.
    case 'PermissionRequest':
      // A question with choices is noted before it's shown.
      if (tool !== QUESTION) waiting.add(call(event, tool, input), allow(tool, input))
      return false

    case 'Notification':
      if (waiting.all().length === 0) waiting.add(PROMPT, 'It needs your answer')
      return true

    case 'ElicitationResult':
      waiting.drop(PROMPT)
      return false

    case 'PreToolUse':
      waiting.add(event.tool_use_id, asks(input.questions[0]))
      return true

    case 'PostToolUse':
      waiting.drop(call(event, tool, input))
      waiting.drop(event.tool_use_id)
      return card(event, waiting)

    // Every tool Claude called at once is over, those refused too.
    case 'PostToolBatch':
      for (const one of event.tool_calls) {
        waiting.drop(call(event, one.tool_name, one.tool_input))
        waiting.drop(one.tool_use_id)
      }
      return false

    // Stopped by hand: whoever did that is looking at it.
    case 'Interrupt':
      waiting.clear((key) => !isCard(key))
      waiting.settle((key) => !isCard(key))
      return false
  }
  return false
}

// Whether a project's tool left something for a person.
function card({ tool_name: tool, tool_input: input, tool_response: response }, waiting) {
  if (tool === RENAME) waiting.place = { ...waiting.place, title: input.title }
  if (tool === CHECKLIST) waiting.place = { ...waiting.place, heading: input.text.split('\n')[0] }
  // Answered in words or withdrawn, and all done.
  if (tool === CLOSE) waiting.drop(CARD + '-' + input.message_id)
  if (tool === RESOLVE && input.resolved === true) {
    waiting.clear(() => true)
    waiting.settle(() => true)
  }
  if (tool === DECISION) {
    // By its own id, which closing it names.
    const id = /message_id\W+(cmsg_\w+)/.exec(JSON.stringify(response ?? null))?.[1]
    waiting.add(id === undefined ? CARD : CARD + '-' + id, asks(input))
    return true
  }
  if (tool !== MESSAGE || !['needs_you', 'ready'].includes(input.update_type)) return false
  // Often sent right after a card, which says it better.
  if (!waiting.all().some((w) => isCard(w.key))) waiting.add(CARD, plain(input.text))
  return true
}

function isCard(key) {
  return key.startsWith(CARD)
}

// What a person's words answer.
function byWords(key) {
  return key === PROMPT || isCard(key)
}

// A question, with what there is to pick from.
function asks({ question, options = [] }) {
  const choices = options.map((option) => option.label).join(' / ')
  return 'Asks: ' + question + (choices === '' ? '' : ' (' + choices + ')')
}

// Markdown as it reads: a link's words, and no marks.
function plain(text) {
  return text
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s*(#{1,6}|>|[-*+])\s+/gm, '')
    .replace(/\*\*|`+/g, '')
}

// The kind of action, and for a command Claude's own words for it: never the
// command, nor what a connector was given, which may hold anything.
function allow(tool, input) {
  if (tool === 'Bash' && input.description) return 'Asks to run: ' + input.description
  return 'Asks to use ' + tool.replace(/^mcp__/, '').replace(/__/g, ' ')
}

function words(left, place, cwd, env) {
  const more = left.length > 1 ? ' (and ' + (left.length - 1) + ' more)' : ''
  const url = link(place, env)
  const where = describe(place, cwd)
  return [
    'Waiting for you' + (where === null ? '' : ' in ' + line(where, 100)),
    line(left[0].text, 240) + more,
    url ?? 'Answer it on the computer it runs on'
  ].join('\n')
}

// On one line, cut, and with no links: the only one to tap is our own.
function line(text, most) {
  const plain = text
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, ' ')
    .replace(/\S*:\/\/\S*|www\.\S*/gi, '(link)')
  const shown = [...plain.trim()]
  return shown.length > most ? shown.slice(0, most - 1).join('') + '…' : shown.join('')
}

// One asking, told from the same asked by another of the chat's agents.
function call({ agent_id: agent = '' }, tool, input) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify([agent, tool, input]))
    .digest('hex')
    .slice(0, 32)
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
