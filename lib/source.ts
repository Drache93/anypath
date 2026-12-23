import { isLabel } from './label.ts'

// What a message is from, where one end sends for several things: a program,
// a job. It goes beside the text, so an app can show it apart, and before it,
// for whoever reads only that.

// The message as text: what it's from, then what it says.
export function withSource(text: string, source: string): string {
  return source + ': ' + text
}

// What it says alone, for an app that shows the source itself.
export function withoutSource(text: string, source: string): string {
  const said = source + ': '
  return text.startsWith(said) ? text.slice(said.length) : text
}

// A source as an app can show it, from whatever a message says it is, or null.
export function sourceOf(value: unknown): string | null {
  return isLabel(value) ? value : null
}
