import { existsSync, statSync } from 'node:fs'
import path from 'node:path'
import type {
  Adapter,
  AgentInfo,
  AgentSession,
  ListOptions,
  ReadOptions,
  SearchMatch,
  SearchOptions,
  SessionMeta,
  SessionStats,
  StatsBucket,
  StatsOptions,
} from './types.js'
import { adapters } from './adapters/index.js'
import {
  parseSince,
  resetWarnings,
  resolveHome,
  warn,
} from './util.js'

export * from './types.js'
export { adapters, getAdapter } from './adapters/index.js'
export { resetWarnings, parseSince }

/** Lists the supported agents and the directories they read from. */
export function listAgents(options: { home?: string } = {}): AgentInfo[] {
  const home = resolveHome(options.home)
  return adapters.map((adapter) => ({
    id: adapter.id,
    name: adapter.name,
    dirs: adapter.dirs(home),
  }))
}

function sortByNewest(metas: SessionMeta[]): SessionMeta[] {
  return metas.sort((a, b) => {
    const ta = Date.parse(a.updatedAt) || 0
    const tb = Date.parse(b.updatedAt) || 0
    if (tb !== ta) return tb - ta
    const sa = Date.parse(a.startedAt) || 0
    const sb = Date.parse(b.startedAt) || 0
    if (sb !== sa) return sb - sa
    return a.id.localeCompare(b.id)
  })
}

export async function listSessions(
  options: ListOptions = {},
): Promise<SessionMeta[]> {
  const home = resolveHome(options.home)
  const sinceMs = parseSince(options.since)
  const selected: Adapter[] = options.agent
    ? adapters.filter((adapter) => adapter.id === options.agent)
    : adapters
  if (options.agent && selected.length === 0) {
    throw new Error(
      `Unknown agent "${options.agent}". Known agents: ${adapters
        .map((a) => a.id)
        .join(', ')}`,
    )
  }

  const results: SessionMeta[] = []
  for (const adapter of selected) {
    try {
      const metas = await adapter.list(home)
      for (const meta of metas) {
        if (sinceMs !== undefined) {
          const ts = Date.parse(meta.updatedAt)
          if (Number.isNaN(ts) || ts < sinceMs) continue
        }
        results.push(meta)
      }
    } catch (error) {
      warn(
        `${adapter.id} listing failed (${error instanceof Error ? error.message : String(error)})`,
      )
    }
  }
  sortByNewest(results)
  if (typeof options.limit === 'number' && options.limit >= 0) {
    return results.slice(0, options.limit)
  }
  return results
}

function detectAdapterForPath(filePath: string): Adapter | undefined {
  const normalized = filePath.split(path.sep).join('/')
  if (normalized.includes('/.claude/projects/')) {
    return adapters.find((a) => a.id === 'claude-code')
  }
  if (normalized.includes('/.codex/sessions/')) {
    return adapters.find((a) => a.id === 'codex')
  }
  if (normalized.includes('/.pi/agent/sessions/')) {
    return adapters.find((a) => a.id === 'pi')
  }
  if (normalized.includes('/.gemini/tmp/')) {
    return adapters.find((a) => a.id === 'gemini-cli')
  }
  if (
    normalized.includes('/.local/share/opencode/storage/') ||
    normalized.includes('/.config/opencode/storage/') ||
    normalized.includes('/.local/share/opencode/opencode.db')
  ) {
    return adapters.find((a) => a.id === 'opencode')
  }
  return undefined
}

function existsFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile()
  } catch {
    return false
  }
}

export async function readSession(
  idOrPath: string,
  options: ReadOptions = {},
): Promise<AgentSession> {
  const home = resolveHome(options.home)

  const isPseudoDbPath = /\.db#[^/\\]+$/.test(idOrPath)
  if (isPseudoDbPath) {
    const adapter = detectAdapterForPath(idOrPath)
    if (adapter) return adapter.read(idOrPath)
  }

  if (existsFile(idOrPath)) {
    const detected = detectAdapterForPath(idOrPath)
    if (detected) {
      return detected.read(idOrPath)
    }
    // Unknown location: try each adapter in order.
    let lastError: unknown
    for (const adapter of adapters) {
      try {
        return await adapter.read(idOrPath)
      } catch (error) {
        lastError = error
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error(`Could not read session file: ${idOrPath}`)
  }

  const metas = await listSessions({ home })
  let match = metas.find((meta) => meta.id === idOrPath)
  if (!match) {
    const prefixMatches = metas.filter((meta) => meta.id.startsWith(idOrPath))
    if (prefixMatches.length > 0) {
      match = prefixMatches[0]
    }
  }
  if (!match) {
    throw new Error(
      `Session not found: ${idOrPath} (use list to see available session ids, or pass a file path)`,
    )
  }
  const adapter = adapters.find((a) => a.id === match.agent)
  if (!adapter) {
    throw new Error(`No adapter registered for agent "${match.agent}"`)
  }
  return adapter.read(match.path)
}

function buildSnippet(text: string, index: number, length: number): string {
  const radius = 60
  const start = Math.max(0, index - radius)
  const end = Math.min(text.length, index + Math.max(length, 1) + radius)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < text.length ? '…' : ''
  return `${prefix}${text.slice(start, end).replace(/\s+/g, ' ')}${suffix}`
}

export async function searchSessions(
  query: string,
  options: SearchOptions = {},
): Promise<SearchMatch[]> {
  if (!query) throw new Error('search query must not be empty')
  let matcher: (text: string) => { index: number; length: number } | null
  if (options.regex) {
    let re: RegExp
    try {
      re = new RegExp(query, 'i')
    } catch (error) {
      throw new Error(
        `Invalid regular expression "${query}": ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    matcher = (text) => {
      re.lastIndex = 0
      const m = re.exec(text)
      return m ? { index: m.index, length: m[0].length } : null
    }
  } else {
    const needle = query.toLowerCase()
    matcher = (text) => {
      const index = text.toLowerCase().indexOf(needle)
      return index === -1 ? null : { index, length: query.length }
    }
  }

  const limit = options.limit ?? 50
  if (limit <= 0) return []
  const metas = await listSessions({
    home: options.home,
    agent: options.agent,
    since: options.since,
  })
  const matches: SearchMatch[] = []
  for (const meta of metas) {
    if (matches.length >= limit) break
    const adapter = adapters.find((a) => a.id === meta.agent)
    if (!adapter) continue
    let session: AgentSession
    try {
      session = await adapter.read(meta.path)
    } catch (error) {
      warn(
        `${meta.path}: skipped (${error instanceof Error ? error.message : String(error)})`,
      )
      continue
    }
    for (let i = 0; i < session.messages.length; i++) {
      const message = session.messages[i]
      if (!message) continue
      const hit = matcher(message.text)
      if (!hit) continue
      const match: SearchMatch = {
        sessionId: meta.id,
        agent: meta.agent,
        path: meta.path,
        messageIndex: i,
        role: message.role,
        text: message.text,
        snippet: buildSnippet(message.text, hit.index, hit.length),
        session: meta,
      }
      if (message.ts) match.ts = message.ts
      matches.push(match)
      if (matches.length >= limit) break
    }
  }
  return matches
}

function emptyBucket(): StatsBucket {
  return {
    sessions: 0,
    messages: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  }
}

function addToBucket(bucket: StatsBucket, meta: SessionMeta): void {
  bucket.sessions++
  bucket.messages += meta.messageCount
  if (meta.tokens) {
    bucket.tokens.input += meta.tokens.input ?? 0
    bucket.tokens.output += meta.tokens.output ?? 0
    bucket.tokens.cacheRead += meta.tokens.cacheRead ?? 0
    bucket.tokens.cacheWrite += meta.tokens.cacheWrite ?? 0
  }
  if (typeof meta.cost === 'number' && Number.isFinite(meta.cost)) {
    bucket.cost = (bucket.cost ?? 0) + meta.cost
  }
}

export async function sessionStats(
  options: StatsOptions = {},
): Promise<SessionStats> {
  const metas = await listSessions({ home: options.home, since: options.since })
  const total = emptyBucket()
  const byAgent: Record<string, StatsBucket> = {}
  const byDay: Record<string, StatsBucket> = {}
  for (const meta of metas) {
    addToBucket(total, meta)
    const agentBucket = (byAgent[meta.agent] ??= emptyBucket())
    addToBucket(agentBucket, meta)
    const daySource = meta.startedAt || meta.updatedAt
    const day = daySource.slice(0, 10)
    const dayBucket = (byDay[day] ??= emptyBucket())
    addToBucket(dayBucket, meta)
  }
  const stats: SessionStats = {
    ...total,
    byAgent,
    byDay,
  }
  if (total.cost === undefined) delete stats.cost
  return stats
}

const api = {
  listAgents,
  listSessions,
  readSession,
  searchSessions,
  sessionStats,
}

export default api
