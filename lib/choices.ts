// A question with its answers to pick from: what goes beside its text, so an
// app can show them as buttons, and the line that says them in the text, for
// whoever reads only that.

// The most there can be, and how long each: more isn't for buttons.
const MOST = 8
const LONGEST = 40

// The question as text: under it, the answers it takes.
export function withChoices(text: string, choices: string[]): string {
  return text + line(choices)
}

// The question alone, for an app that shows the answers itself.
export function question(text: string, choices: string[]): string {
  const said = line(choices)
  return text.endsWith(said) ? text.slice(0, -said.length) : text
}

// Answers as buttons can show them, from whatever a message says they are, or
// null: all or none, as a question with one missing asks something else.
export function choicesOf(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MOST) return null
  if (!value.every(isChoice)) return null
  // Two that are the same but for capitals are one answer to whoever asked.
  const words = new Set(value.map((choice) => choice.toLowerCase()))
  return words.size === value.length ? value : null
}

// What's on a button is what's sent, so nothing hidden in it, and one line.
function isChoice(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value !== '' &&
    value === value.trim() &&
    [...value.slice(0, LONGEST * 2 + 1)].length <= LONGEST &&
    // Joiners are part of emoji and some scripts.
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value.replace(/[\u200c\u200d]/g, ''))
  )
}

function line(choices: string[]): string {
  return '\n\nAnswer: ' + choices.join(' / ')
}
