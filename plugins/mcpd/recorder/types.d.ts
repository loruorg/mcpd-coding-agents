/** Any JSON value, as a transcript or a rollout file holds it. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json | undefined }
export type JsonObject = { [key: string]: Json | undefined }

/** T, with each field that can be undefined turned into one that can be missing. */
export type Compact<T> = {
  [K in keyof T as undefined extends T[K] ? never : K]: T[K]
} & {
  [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined>
}

export type SpanKind =
  'agent_run' | 'model_generation' | 'tool_call' | 'mcp_tool_call' | 'provider_tool_call' | 'generic'
export type SpanStatus = 'ok' | 'error' | 'cancelled'

export interface TokenUsage {
  input_tokens?: number
  output_tokens?: number
  total_tokens?: number
  input_details?: {
    text?: number
    cache_read?: number
    cache_write?: number
    cache_write_5m?: number
    cache_write_1h?: number
  }
  output_details?: { reasoning?: number }
}

/** One span of mcpd's native ingest format, as `POST /v1/ingest` takes it. */
export interface Span {
  trace_id: string
  span_id: string
  parent_span_id?: string
  name: string
  kind: SpanKind
  status: SpanStatus
  start_time: string
  end_time: string
  is_root: boolean
  entity_kind?: string
  entity_name?: string
  input?: Json
  output?: Json
  attributes?: JsonObject
  metadata?: JsonObject
  usage?: TokenUsage
  finish_reason?: string
  mcp_server?: string
  error?: { message: string; kind?: string }
  tags?: string[]
  correlation: {
    project: string
    session_id: string
    service_name: string
    service_version?: string
  }
  model?: string
  provider?: string
}

export interface Settings {
  endpoint: string
  apiKey: string | undefined
  project: string
  /** False leaves prompts, answers, tool inputs and tool results out. */
  content: boolean
}

/** What a reader needs beside the rows. */
export interface Context {
  settings: Settings
  /** The path of the session file, to find the files beside it. */
  path: string
  /** A whole file, or undefined when it is missing. */
  readText: (path: string) => Promise<string | undefined>
  /** The first lines of a file, where a session says what wrote it. */
  readHead: (path: string) => Promise<string>
  size: (path: string) => Promise<number | undefined>
  list: (path: string) => Promise<string[]>
  now: () => number
  /** True when nothing more will be written: an open turn was cut off. */
  isFinal: boolean
}

/** One line of a session file, and the bytes it takes up. */
export interface Row {
  value: JsonObject
  start: number
  end: number
}

/** What a reader made of the rows it was given. */
export interface Reading {
  spans: Span[]
  /** Where the next reading starts: the first byte that is not recorded yet. */
  next: number
  agents: Agents
  /** False when more is about to be written, so it is worth another look. */
  isSettled: boolean
}

/** Where a sub-agent's spans hang, and how much of its file is recorded. */
export interface AgentState {
  traceId: string
  parentSpanId: string
  name: string
  /** How many of its runs are recorded. A sub-agent can be woken again. */
  runs: number
  /** The size of its file at that time. The same size means nothing is new. */
  size: number
}

/** Sub-agents by the path of their file. */
export type Agents = { [path: string]: AgentState }

export interface SessionState {
  path: string
  offset: number
  agents: Agents
  /** Milliseconds since the epoch, for clearing out old sessions. */
  at: number
}

/** The few things the recorder asks of the program it runs in. */
export interface Host {
  /** The size of a file in bytes, or undefined when it is missing. */
  size: (path: string) => Promise<number | undefined>
  read: (path: string, offset: number, length: number) => Promise<Uint8Array>
  list: (path: string) => Promise<string[]>
  post: (
    url: string,
    headers: Record<string, string>,
    body: string,
  ) => Promise<{ status: number; text: string }>
  loadState: (sessionId: string) => Promise<SessionState | undefined>
  saveState: (sessionId: string, state: SessionState | undefined) => Promise<void>
  listStates: () => Promise<string[]>
  now: () => number
}

export type Reader = (sessionId: string, rows: Row[], agents: Agents, context: Context) => Promise<Reading>
