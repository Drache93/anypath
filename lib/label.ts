const LONGEST = 40

// A few words an app can show whole, on a button or over a message: one line
// with nothing hidden in it.
export function isLabel(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value !== '' &&
    value === value.trim() &&
    [...value.slice(0, LONGEST * 2 + 1)].length <= LONGEST &&
    // Joiners are part of emoji and some scripts.
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value.replace(/[\u200c\u200d]/g, ''))
  )
}
