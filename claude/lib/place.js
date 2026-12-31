import os from 'os'
import path from 'path'

// What a message to a project's thread says about where it is: its project,
// its thread and the thread's title. Only what's there, so a later message
// adds to an earlier one.
export function readPlace(prompt) {
  const text = unescape(prompt)
  const place = {}
  const project = /<project id="(chan_\w+)"(?: name="([^"]*)")?/.exec(text)
  if (project === null) return place
  place.project = project[1]
  if (project[2]) place.projectName = project[2]
  const thread = /<thread ts="(cmsg_\w+)"/.exec(text)
  if (thread !== null) place.thread = thread[1]
  const title = /^Thread title: "(.+)"$/m.exec(text)
  if (title !== null) place.title = title[1]
  return place
}

// What Claude Code or a project gives a chat by itself, not a person.
const MARKED = /^\s*<(wake|relay|coordinator-relay|system-|task-notification|agent-message)/

// When a person last wrote the words of theirs that another Claude passes on
// here, in ms; 0 if none. Older ones may be there only as background.
export function passedOn(prompt) {
  const cited = unescape(prompt).matchAll(/<cited ([^>]*author="user"[^>]*)>/g)
  const times = [...cited].map(([, about]) => Date.parse(/ at="([^"]+)"/.exec(about)?.[1]))
  return Math.max(0, ...times.filter((time) => !Number.isNaN(time)))
}

// Whether a person wrote this. In a project, much of what a thread is given
// comes from Claude or the project itself, and it's marked when it doesn't.
export function byPerson(prompt, place) {
  if (/<message trigger="true" from="human"/.test(unescape(prompt))) return true
  return place.project === undefined && !MARKED.test(prompt)
}

// What the person last wrote here, or null for what Claude or the project did.
export function lastSaid(prompt, place) {
  if (place.project === undefined && !MARKED.test(prompt)) return prompt
  const said = /<message trigger="true" from="human"[^>]*>([^]*?)<\/message>/.exec(unescape(prompt))
  return said === null ? null : said[1]
}

// Which chat, in words: its title, else what its checklist is headed, else what
// it was last asked. Hooks may start after the message with the title in it.
// Null when nothing says: a home folder's name says nothing.
export function describe(place, cwd) {
  const title = place.title ?? place.heading
  const home = cwd === os.homedir() || path.dirname(cwd) === '/home'
  const name =
    place.projectName ?? (place.project !== undefined || home ? null : path.basename(cwd))
  if (title !== undefined) return name === null ? title : name + ': ' + title
  if (place.said === undefined) return name
  const said = '“' + place.said + '”'
  return name === null ? said : name + ': ' + said
}

// Where to answer, or null if it's only on that computer.
export function link(place, env) {
  if (place.project && place.thread) {
    return 'https://claude.ai/code/project/' + place.project + '?thread=' + place.thread
  }
  const id = env.CLAUDE_CODE_REMOTE_SESSION_ID ?? env.CLAUDE_CODE_BRIDGE_SESSION_ID
  if (!id) return null
  return 'https://claude.ai/code/' + id.replace(/^cse_/, 'session_')
}

function unescape(text) {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#34;|&quot;/g, '"')
}
