// The parts of modules and globals without types of their own that the
// command uses.
declare const Bare: { argv: string[]; exit(code?: number): never }

declare module 'paparam' {
  type Part = object
  interface Parsed {
    args: Record<string, string>
    flags: Record<string, any>
  }
  interface Command {
    parse(argv: string[]): Command | null
    help(): string
    running: Promise<void> | null
    bailed: object | null
  }
  export function command(name: string, ...parts: (Part | ((parsed: Parsed) => unknown))[]): Command
  export function arg(name: string, description: string): Part
  export function flag(name: string, description: string): Part & { multiple(): Part }
  export function footer(text: string): Part
  export function header(text: string): Part
  export function summary(text: string): Part
}

interface ImportMeta {
  dirname: string
}
