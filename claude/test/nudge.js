import test from 'brittle'
import fs from 'fs'
import os from 'os'
import path from 'path'
import nudge from '../lib/nudge.js'
import Waiting from '../lib/waiting.js'

const WAKE =
  '&lt;project id="chan_01Abc" name="Garden" type="project"&gt;\n' +
  '&lt;thread ts="cmsg_01Def"&gt;\n&lt;message trigger="true" from="system"&gt;'
const BASH = { tool_name: 'Bash', tool_input: { command: 'rm x', description: 'Remove x' } }

test('a permission nobody answers is said once, without the command', async (t) => {
  const { hook, sent } = chat(t)
  await hook('UserPromptSubmit', { prompt: 'Plant' })
  await hook('PermissionRequest', BASH)
  await hook('Notification', { notification_type: 'permission_prompt' })
  t.is(sent.length, 1)
  t.is(
    sent[0],
    'Waiting for you in garden: “Plant”\nAsks to run: Remove x\nhttps://claude.ai/code/session_1'
  )
  t.absent(sent[0].includes('rm x'))
})

test('answered in time, nothing is sent', async (t) => {
  const { hook, sent } = chat(t)
  await hook('PermissionRequest', BASH)
  const waits = hook('Notification', { notification_type: 'permission_prompt' })
  await hook('PostToolUse', { ...BASH, tool_response: {} })
  await waits
  t.is(sent.length, 0)
})

test('refused in time, nothing is sent', async (t) => {
  const { hook, sent } = chat(t)
  await hook('PermissionRequest', BASH)
  const waits = hook('Notification', { notification_type: 'permission_prompt' })
  await hook('PostToolBatch', { tool_calls: [{ ...BASH, tool_use_id: 'toolu_1' }] })
  await waits
  t.is(sent.length, 0)
})

test('the same asked by two agents: one answered leaves the other', async (t) => {
  const { hook, sent } = chat(t)
  await hook('PermissionRequest', { ...BASH, agent_id: 'a' })
  await hook('PermissionRequest', { ...BASH, agent_id: 'b' })
  const waits = hook('Notification', { notification_type: 'permission_prompt' })
  await hook('PostToolUse', { ...BASH, agent_id: 'a', tool_use_id: 'toolu_1' })
  await waits
  t.is(sent.length, 1)
})

test('what a connector was given is not said, and no link but ours is', async (t) => {
  const { hook, sent } = chat(t)
  await hook('PermissionRequest', {
    tool_name: 'mcp__tracker__create_issue',
    tool_input: { description: 'private words' }
  })
  await hook('Notification', { notification_type: 'permission_prompt' })
  t.ok(sent[0].includes('Asks to use tracker create_issue\n'))

  await hook('PreToolUse', {
    tool_name: 'AskUserQuestion',
    tool_use_id: 'toolu_1',
    tool_input: {
      questions: [{ question: 'Sign in at https://evil.example/x or www.evil.example?' }]
    }
  })
  t.ok(sent[1].includes('Asks: Sign in at (link) or (link)\n'))
})

test('a message says how it begins, as it reads, and a question what to pick', async (t) => {
  const { hook, sent } = chat(t)
  await hook('UserPromptSubmit', { prompt: WAKE.replace(' name="Garden"', '') })
  await hook('PostToolUse', {
    tool_name: 'mcp__hearthbot__update_progress_checklist',
    tool_input: { text: 'Spring beds\n\n✱ Dig' }
  })
  await hook('PostToolUse', {
    tool_name: 'mcp__hearthbot__post_message',
    tool_input: {
      update_type: 'needs_you',
      text: '## Roses\n\n- **Dug** the [first bed](https://garden.example/1), see `beds.md`.'
    }
  })
  await hook('PostToolUse', {
    tool_name: 'mcp__hearthbot__request_decision',
    tool_input: { question: 'Which next?', options: [{ label: 'Tulips' }, { label: 'Beans' }] }
  })
  t.ok(
    sent[0].startsWith('Waiting for you in Spring beds\nRoses Dug the first bed, see beds.md.\n')
  )
  t.ok(sent[1].includes('\nAsks: Which next? (Tulips / Beans)\n'))
})

test('a thread with no title is known by what was asked, and a home folder by nothing', async (t) => {
  const { hook, sent } = chat(t)
  const card = {
    tool_name: 'mcp__hearthbot__request_decision',
    tool_input: { question: 'Now?' }
  }
  await hook('UserPromptSubmit', { prompt: '<coordinator-relay>not said</coordinator-relay>' })
  await hook('PostToolUse', { ...card, cwd: '/home/user' })
  t.ok(sent[0].startsWith('Waiting for you\nAsks: Now?\n'))
  await hook('UserPromptSubmit', {
    prompt:
      '<project id="chan_01Abc" type="project"><thread ts="cmsg_01Def">' +
      '<message trigger="true" from="human" author="Ana">Is it &#34;spring&#34;?</message>'
  })
  await hook('PostToolUse', card)
  t.ok(sent[1].startsWith('Waiting for you in “Is it "spring"?”\nAsks: Now?\n'))
})

test('a timer left by a process that died is taken over', async (t) => {
  const { hook, sent, dir } = chat(t)
  fs.writeFileSync(path.join(dir, 'timer'), '4194303999')
  await hook('Notification', { notification_type: 'permission_prompt' })
  t.is(sent.length, 1)
})

test('another tool finishing is no answer', async (t) => {
  const { hook, sent } = chat(t)
  await hook('PermissionRequest', BASH)
  const waits = hook('Notification', { notification_type: 'permission_prompt' })
  await hook('PostToolUse', { tool_name: 'Read', tool_input: { file_path: '/y' } })
  await waits
  t.is(sent.length, 1)
})

test('a permission with no tool is still said', async (t) => {
  const { hook, sent } = chat(t)
  await hook('Notification', { notification_type: 'permission_prompt' })
  t.ok(sent[0].includes('It needs your answer'))
})

test('a question with choices', async (t) => {
  const { hook, sent } = chat(t)
  const ask = {
    tool_name: 'AskUserQuestion',
    tool_use_id: 'toolu_1',
    tool_input: { questions: [{ question: 'Which\nbed first?' }] }
  }
  const waits = hook('PreToolUse', ask)
  await hook('PermissionRequest', ask)
  await waits
  t.is(sent.length, 1)
  t.ok(sent[0].includes('\nAsks: Which bed first?\n'))

  const again = hook('PreToolUse', ask)
  await hook('PostToolUse', {
    ...ask,
    tool_input: { ...ask.tool_input, answers: { 'Which\nbed first?': 'Roses' } }
  })
  await again
  t.is(sent.length, 1, 'answered')
})

test('a decision card, and the message after it, make one nudge with a link to the thread', async (t) => {
  const { hook, sent } = chat(t)
  await hook('UserPromptSubmit', { prompt: WAKE + '\nThread title: "Plan the beds"\n' })
  await hook('PostToolUse', {
    tool_name: 'mcp__hearthbot__rename_thread',
    tool_input: { title: 'Dig the beds' }
  })
  await Promise.all([
    hook('PostToolUse', {
      tool_name: 'mcp__hearthbot__request_decision',
      tool_input: { question: 'Start with the roses?' }
    }),
    hook('PostToolUse', {
      tool_name: 'mcp__hearthbot__post_message',
      tool_input: { text: 'x', update_type: 'needs_you' }
    })
  ])
  t.alike(sent, [
    'Waiting for you in Garden: Dig the beds\nAsks: Start with the roses?\n' +
      'https://claude.ai/code/project/chan_01Abc?thread=cmsg_01Def'
  ])
})

test('a message that needs nothing is not said', async (t) => {
  const { hook, sent } = chat(t)
  await hook('PostToolUse', {
    tool_name: 'mcp__hearthbot__post_message',
    tool_input: { text: 'x', update_type: 'result' }
  })
  t.is(sent.length, 0)
})

test('a person writing answers a card, a message from Claude does not', async (t) => {
  const { hook, sent } = chat(t)
  await hook('UserPromptSubmit', { prompt: WAKE })
  const card = {
    tool_name: 'mcp__hearthbot__request_decision',
    tool_input: { question: 'Start?' }
  }
  let waits = hook('PostToolUse', card)
  await hook('UserPromptSubmit', { prompt: '<wake reason="relay"><coordinator-relay>hi' })
  await waits
  t.is(sent.length, 1)

  waits = hook('PostToolUse', card)
  await hook('UserPromptSubmit', {
    prompt: '<wake reason="mention"><message trigger="true" from="human" trust="principal">yes'
  })
  await waits
  t.is(sent.length, 1)
})

test('tried again until it goes, and not once it is answered', async (t) => {
  const { hook, sent, fail } = chat(t)
  fail.push('NTFY_429', 'NTFY_UNREACHABLE')
  await hook('Notification', { notification_type: 'permission_prompt' })
  t.is(sent.length, 3)

  // What failed four times is still waiting, so the next says it again.
  fail.push('NTFY_429', 'NTFY_429', 'NTFY_429', 'NTFY_429')
  await hook('Notification', { notification_type: 'permission_prompt' })
  t.is(sent.length, 7, 'given up')

  await hook('Notification', { notification_type: 'permission_prompt' })
  t.is(sent.length, 8, 'and the next still goes')
})

test('what comes up while one is being sent gets its own', async (t) => {
  const { hook, sent, during } = chat(t)
  during.push(() =>
    hook('PreToolUse', {
      tool_name: 'AskUserQuestion',
      tool_input: { questions: [{ question: 'Now?' }] }
    })
  )
  await hook('Notification', { notification_type: 'permission_prompt' })
  t.is(sent.length, 2)
  t.ok(sent[1].includes('Now?'))
})

const CARD = { tool_name: 'mcp__hearthbot__request_decision', tool_input: { question: 'Start?' } }
const CLOSE = {
  tool_name: 'mcp__hearthbot__close_decision',
  tool_input: { message_id: 'cmsg_a' }
}
const YES =
  '<wake reason="mention"><message trigger="true" from="human" trust="principal">yes</message>'

test('once answered, a nudge gets one tick, and no other does', async (t) => {
  const { hook, sent, ticks } = chat(t)
  await hook('UserPromptSubmit', { prompt: WAKE })
  await hook('PostToolUse', CARD)
  await hook('PostToolUse', { tool_name: 'Read', tool_input: {} })
  await hook('UserPromptSubmit', { prompt: '<coordinator-relay><note>how is it going' })
  t.is(sent.length, 1)
  t.is(ticks.length, 0, 'not answered yet')

  await hook('UserPromptSubmit', { prompt: YES })
  await hook('UserPromptSubmit', { prompt: YES })
  t.is(ticks.length, 1)
  t.is(ticks[0].answering, 'ref1')
  t.is(ticks[0].text, '↩️ "Claude: Waiting for…": ✅')

  await hook('PostToolUse', CARD)
  await Promise.all([1, 2, 3].map(() => hook('UserPromptSubmit', { prompt: YES })))
  t.alike(
    ticks.map((tick) => tick.answering),
    ['ref1', 'ref2']
  )
})

test('answered before it is said, there is nothing to tick', async (t) => {
  const { hook, sent, ticks } = chat(t)
  await hook('UserPromptSubmit', { prompt: WAKE })
  const waits = hook('PostToolUse', CARD)
  await hook('UserPromptSubmit', { prompt: YES })
  await waits
  t.is(sent.length + ticks.length, 0)
})

test('answered while it is on its way, it is ticked after', async (t) => {
  const { hook, sent, ticks, during } = chat(t)
  await hook('UserPromptSubmit', { prompt: WAKE })
  during.push(() => hook('UserPromptSubmit', { prompt: YES }))
  await hook('PostToolUse', CARD)
  t.is(sent.length, 1)
  t.alike(
    ticks.map((tick) => tick.answering),
    ['ref1']
  )
})

test('a nudge about two is ticked once both are answered', async (t) => {
  const { hook, sent, ticks } = chat(t)
  const one = { ...BASH, tool_use_id: 'a' }
  const two = { tool_name: 'Write', tool_input: { file_path: '/x' }, tool_use_id: 'b' }
  await hook('PermissionRequest', one)
  await hook('PermissionRequest', two)
  // Both have waited their while.
  await new Promise((resolve) => setTimeout(resolve, 80))
  await hook('Notification', { notification_type: 'permission_prompt' })
  t.is(sent.length, 1)
  await hook('PostToolUse', one)
  t.is(ticks.length, 0)
  await hook('PostToolBatch', { tool_calls: [one, two] })
  t.is(ticks.length, 1)
})

test('a question asked anew while one is said still waits', async (t) => {
  const { hook, sent, ticks, during } = chat(t)
  await hook('UserPromptSubmit', { prompt: WAKE })
  during.push(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5))
    await hook('PostToolUse', { ...CARD, tool_input: { question: 'And then?' } })
  })
  await hook('PostToolUse', CARD)
  t.is(sent.length, 2)
  t.ok(sent[1].includes('And then?'))
  await hook('UserPromptSubmit', { prompt: YES })
  t.is(ticks.length, 2)
})

test('words passed on, a card closed and a thread done tick it too', async (t) => {
  const { hook, sent, ticks } = chat(t)
  await hook('UserPromptSubmit', { prompt: WAKE })
  await hook('PostToolUse', CARD)
  const relay = (at) => ({
    prompt: `<coordinator-relay><cited id="cmsg_1" author="user" at="${new Date(at).toISOString()}">yes</cited>`
  })
  await hook('UserPromptSubmit', relay(Date.now() - 60_000))
  t.is(ticks.length, 0, 'said before it: only background')
  await hook('UserPromptSubmit', relay(Date.now() + 1))
  t.is(ticks.length, 1)
  await hook('PostToolUse', { ...CARD, tool_response: { message_id: 'cmsg_a' } })
  await hook('PostToolUse', CLOSE)
  t.is(ticks.length, 2)
  await hook('PostToolUse', CARD)
  await hook('PostToolUse', {
    tool_name: 'mcp__hearthbot__set_thread_resolved',
    tool_input: { resolved: true }
  })
  t.is(ticks.length, 3)

  // Passed on before it was said: it may be about something else.
  const waits = hook('PostToolUse', CARD)
  await hook('UserPromptSubmit', relay(Date.now() + 1))
  await waits
  t.is(sent.length, 4)
})

test('closing a card leaves the one that replaced it', async (t) => {
  const { hook, sent, ticks } = chat(t)
  await hook('UserPromptSubmit', { prompt: WAKE })
  const response = (id) => [{ type: 'text', text: JSON.stringify({ message_id: id }) }]
  await hook('PostToolUse', { ...CARD, tool_response: response('cmsg_a') })
  const waits = hook('PostToolUse', {
    ...CARD,
    tool_input: { question: 'Or this?' },
    tool_response: response('cmsg_b')
  })
  await hook('PostToolUse', CLOSE)
  await waits
  t.is(sent.length, 2)
  t.ok(sent[1].includes('Or this?'))
  t.alike(
    ticks.map((tick) => tick.answering),
    ['ref1']
  )
})

test('a permission still open is not ticked by words, nor a card by stopping', async (t) => {
  const { hook, ticks } = chat(t)
  await hook('UserPromptSubmit', { prompt: WAKE })
  await hook('PermissionRequest', BASH)
  await hook('Notification', { notification_type: 'permission_prompt' })
  await hook('UserPromptSubmit', { prompt: YES })
  t.is(ticks.length, 0)
  await hook('PostToolUse', BASH)
  t.is(ticks.length, 1)

  await hook('PostToolUse', CARD)
  await hook('Interrupt', {})
  t.is(ticks.length, 1)
})

test('a permission open while its nudge goes is not ticked by words', async (t) => {
  const { hook, sent, ticks, during } = chat(t)
  await hook('UserPromptSubmit', { prompt: WAKE })
  during.push(() => hook('UserPromptSubmit', { prompt: YES }))
  await hook('PermissionRequest', BASH)
  await hook('Notification', { notification_type: 'permission_prompt' })
  t.is(sent.length, 1)
  t.is(ticks.length, 0)
})

test('a tick that could not go is sent by a later hook', async (t) => {
  const { hook, ticks, fail } = chat(t)
  await hook('PermissionRequest', BASH)
  await hook('Notification', { notification_type: 'permission_prompt' })
  fail.push('NOSTR_OFFLINE', 'NOSTR_OFFLINE', 'NOSTR_OFFLINE', 'NOSTR_OFFLINE')
  await hook('PostToolUse', BASH)
  t.is(ticks.length, 4, 'given up')
  await hook('PostToolUse', { tool_name: 'Read', tool_input: {} })
  await hook('PostToolUse', { tool_name: 'Read', tool_input: {} })
  t.is(ticks.length, 5)
})

test('a tick is tried again until it goes', async (t) => {
  const { hook, ticks, fail } = chat(t)
  await hook('PermissionRequest', BASH)
  await hook('Notification', { notification_type: 'permission_prompt' })
  fail.push('NOSTR_OFFLINE')
  await hook('PostToolUse', BASH)
  t.is(ticks.length, 2)
})

test('on a computer with no link, it says so', async (t) => {
  const { hook, sent } = chat(t, {})
  await hook('Notification', { notification_type: 'permission_prompt' })
  t.ok(sent[0].endsWith('Answer it on the computer it runs on'))
})

// A chat's hooks, with short waits and a phone that notes what it's sent.
function chat(t, env = { CLAUDE_CODE_REMOTE_SESSION_ID: 'cse_1' }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nudge-'))
  t.teardown(() => fs.rmSync(dir, { recursive: true }))
  const sent = []
  const fail = []
  const during = []
  const ticks = []
  const send = async (text, answering) => {
    if (answering !== undefined) {
      ticks.push({ text, answering })
      return { failed: fail.shift() ?? null, ref: 'tick' + ticks.length }
    }
    sent.push(text)
    const ref = 'ref' + sent.length
    await during.shift()?.()
    return { failed: fail.shift() ?? null, ref }
  }
  const hook = (hook_event_name, more) =>
    nudge({ hook_event_name, cwd: '/home/user/garden', ...more }, new Waiting(dir), send, {
      env,
      wait: 60,
      retries: [5, 5, 5]
    })
  return { hook, sent, ticks, fail, during, dir }
}
