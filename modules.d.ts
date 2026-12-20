// Holepunch modules without types of their own, as anypath uses them.
declare module 'protomux'
declare module 'corestore'
declare module '@hyperswarm/secret-stream' {
  export default class NoiseSecretStream {
    constructor(isInitiator: boolean, rawStream?: unknown, opts?: object)
    [key: string]: any
    static keyPair(seed?: unknown): { publicKey: Uint8Array; secretKey: Uint8Array }
  }
}

declare module 'brittle' {
  // The assertions are many and loosely typed; tests read them as any.
  interface Test {
    (name: string, fn: (t: any) => unknown): void
    skip(name: string, fn: (t: any) => unknown): void
  }
  const test: Test
  export default test
}
