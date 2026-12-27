export type AgentId =
  | 'claude-code'
  | 'codex'
  | 'opencode'
  | 'gemini-cli'
  | 'pi'
  | (string & {})

export interface SessionTokens {
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
}

export interface SessionMeta {
  id: string
  agent: AgentId
  path: string
  cwd?: string
  title?: string
  startedAt: string
  updatedAt: string
  model?: string
  messageCount: number
  tokens?: SessionTokens
  /** Recorded cost, only present when the session file itself records a cost. */
  cost?: number
}

export type MessageRole = 'user' | 'assistant' | 'system' | 'tool'

export interface Message {
  role: MessageRole
  text: string
  ts?: string
  model?: string
}

export interface AgentSession extends SessionMeta {
  messages: Message[]
}

export interface ListOptions {
  home?: string
  agent?: AgentId
  since?: string | Date | number
  limit?: number
}

export interface ReadOptions {
  home?: string
}

export interface SearchOptions extends ListOptions {
  regex?: boolean
}

export interface SearchMatch {
  sessionId: string
  agent: AgentId
  path: string
  messageIndex: number
  role: MessageRole
  ts?: string
  text: string
  snippet: string
  session?: SessionMeta
}

export interface StatsOptions {
  home?: string
  since?: string | Date | number
}

export interface StatsBucket {
  sessions: number
  messages: number
  tokens: {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
  }
  cost?: number
}

export interface SessionStats extends StatsBucket {
  byAgent: Record<string, StatsBucket>
  byDay: Record<string, StatsBucket>
}

export interface AgentInfo {
  id: AgentId
  name: string
  dirs: string[]
}

export interface Adapter {
  id: AgentId
  name: string
  dirs(home: string): string[]
  list(home: string): Promise<SessionMeta[]>
  read(path: string): Promise<AgentSession>
}
