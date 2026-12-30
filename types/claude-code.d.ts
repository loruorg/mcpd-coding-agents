/**
 * The part of Claude Code's module API that this plugin uses. Claude Code gives
 * the module the real one when it loads it.
 */
declare module 'claude-code' {
  export type PluginOptions = Readonly<Record<string, string | number | boolean | readonly string[]>>

  export interface EngineInterface {
    clock: { after: (ms: number, fn: () => unknown) => { cancel: () => void } }
    env: { get: (name: string) => Promise<string | undefined> }
    fs: {
      exists: (path: string) => Promise<boolean>
      list: (path: string) => Promise<{ name: string }[]>
      read: (
        path: string,
        options: { as: 'bytes'; offset: number; length: number },
      ) => Promise<{ base64: string }>
      stat: (path: string) => Promise<{ size: number }>
    }
    http: {
      fetch: (
        url: string,
        init: { method: string; headers: Record<string, string>; body: string; timeoutMs: number },
      ) => Promise<{ status: number; text: string }>
    }
    session: { id: () => Promise<string>; root: () => Promise<string> }
    store: {
      get: (key: string) => Promise<unknown>
      set: (key: string, value: unknown) => Promise<unknown>
      delete: (key: string) => Promise<unknown>
      keys: () => Promise<string[]>
    }
    ui: { log: (text: string) => void }
  }

  interface Events {
    'session.start': { cwd: string }
    'session.end': { reason: string; sessionId: string }
    'turn.start': { turnId: string; agentId?: string }
    'turn.complete': { turnId: string; agentId?: string }
  }

  type On = <E extends keyof Events>(
    event: E,
    hook: ($: EngineInterface, e: Events[E], next: (e: Events[E]) => Promise<unknown>) => unknown,
  ) => unknown

  export type Register = (on: On, options: PluginOptions) => void
}
