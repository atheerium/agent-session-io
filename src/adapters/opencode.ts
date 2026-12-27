import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import type {
  Adapter,
  AgentSession,
  Message,
  SessionMeta,
  SessionTokens,
} from '../types.js'
import {
  addTokens,
  cleanModel,
  contentToText,
  emptyTokens,
  fileMtimeIso,
  isRecord,
  isSyntheticUserText,
  makeMessage,
  makeMeta,
  safeJson,
  titleFromText,
  toIso,
  warn,
  walkFiles,
} from '../util.js'

function readJsonFile(filePath: string): unknown {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch (error) {
    warn(
      `${filePath}: skipped (${error instanceof Error ? error.message : String(error)})`,
    )
    return null
  }
}

function legacyPartText(part: unknown): string {
  if (!isRecord(part)) return ''
  if (part.type === 'text' && typeof part.text === 'string') return part.text
  if (part.type === 'tool') {
    const tool = typeof part.tool === 'string' ? part.tool : 'tool'
    const state = isRecord(part.state) ? part.state : undefined
    const input = state && 'input' in state ? state.input : undefined
    const output =
      state && typeof state.output === 'string'
        ? state.output
        : state && state.output != null
          ? safeJson(state.output)
          : ''
    return `[tool:${tool}] ${safeJson(input)}${output ? ` -> ${output}` : ''}`
  }
  return ''
}

function partsToText(parts: unknown[]): string {
  const pieces: string[] = []
  for (const part of parts) {
    const text = legacyPartText(part)
    if (text && text.trim()) pieces.push(text)
  }
  return pieces.join('\n')
}

function listJsonFiles(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith('.json'))
      .sort()
      .map((name) => path.join(dir, name))
  } catch {
    return []
  }
}

function tokensFromOpenCode(tokens: unknown): Partial<SessionTokens> {
  if (!isRecord(tokens)) return {}
  const cache = isRecord(tokens.cache) ? tokens.cache : undefined
  return {
    input: typeof tokens.input === 'number' ? tokens.input : undefined,
    output: typeof tokens.output === 'number' ? tokens.output : undefined,
    cacheRead:
      cache && typeof cache.read === 'number' ? cache.read : undefined,
    cacheWrite:
      cache && typeof cache.write === 'number' ? cache.write : undefined,
  }
}

// ---------------------------------------------------------------------------
// Legacy JSON storage layout
// ---------------------------------------------------------------------------

async function listLegacy(storageDir: string): Promise<SessionMeta[]> {
  const out: SessionMeta[] = []
  const sessionRoot = path.join(storageDir, 'session')
  const sessionFiles = walkFiles(
    sessionRoot,
    (name) => name.endsWith('.json'),
    4,
  )
  for (const file of sessionFiles) {
    const data = readJsonFile(file)
    if (!isRecord(data) || typeof data.id !== 'string') {
      warn(`${file}: skipped (not an OpenCode session)`)
      continue
    }
    const id = data.id
    const time = isRecord(data.time) ? data.time : undefined
    let startedAt = toIso(time?.created)
    let updatedAt = toIso(time?.updated)
    let model: string | undefined
    let messageCount = 0
    let cost = 0
    let sawCost = false
    const tokens = emptyTokens()
    let sawTokens = false

    const messageFiles = listJsonFiles(path.join(storageDir, 'message', id))
    const messages: Record<string, unknown>[] = []
    for (const mf of messageFiles) {
      const m = readJsonFile(mf)
      if (isRecord(m)) messages.push(m)
    }
    messages.sort((a, b) => {
      const ta = isRecord(a.time)
        ? Number(a.time.created ?? a.time.completed ?? 0)
        : 0
      const tb = isRecord(b.time)
        ? Number(b.time.created ?? b.time.completed ?? 0)
        : 0
      return ta - tb
    })
    for (const m of messages) {
      const role = m.role
      if (role !== 'user' && role !== 'assistant') continue
      messageCount++
      const mTime = isRecord(m.time) ? m.time : undefined
      const mt = toIso(mTime?.completed) ?? toIso(mTime?.created)
      if (mt) {
        if (!startedAt || mt < startedAt) startedAt = mt
        if (!updatedAt || mt > updatedAt) updatedAt = mt
      }
      const mModel = isRecord(m.model)
        ? cleanModel(m.model.id)
        : cleanModel(m.modelID)
      if (mModel) model = mModel
      const mapped = tokensFromOpenCode(m.tokens)
      if (Object.values(mapped).some((v) => typeof v === 'number')) {
        sawTokens = true
        addTokens(tokens, mapped)
      }
      if (typeof m.cost === 'number' && Number.isFinite(m.cost)) {
        sawCost = true
        cost += m.cost
      }
    }
    const meta = makeMeta({
      id,
      agent: 'opencode',
      path: file,
      cwd: typeof data.directory === 'string' ? data.directory : undefined,
      title:
        typeof data.title === 'string' && data.title.trim()
          ? data.title
          : undefined,
      startedAt,
      updatedAt,
      model,
      messageCount,
      tokens: sawTokens ? tokens : undefined,
      cost: sawCost ? cost : undefined,
      fallbackTime: fileMtimeIso(file),
    })
    out.push(meta)
  }
  return out
}

async function readLegacy(filePath: string): Promise<AgentSession> {
  const data = readJsonFile(filePath)
  if (!isRecord(data) || typeof data.id !== 'string') {
    throw new Error(`Not an OpenCode legacy session file: ${filePath}`)
  }
  const sessionId = data.id
  // storage/session/<project>/<id>.json -> storage root is 3 levels up
  const storageRoot = path.resolve(path.dirname(filePath), '..', '..')
  const messagesDir = path.join(storageRoot, 'message', sessionId)
  const partsRoot = path.join(storageRoot, 'part')

  const rawMessages: Record<string, unknown>[] = []
  for (const mf of listJsonFiles(messagesDir)) {
    const m = readJsonFile(mf)
    if (isRecord(m)) rawMessages.push(m)
  }
  rawMessages.sort((a, b) => {
    const ta = isRecord(a.time) ? Number(a.time.created ?? 0) : 0
    const tb = isRecord(b.time) ? Number(b.time.created ?? 0) : 0
    if (ta !== tb) return ta - tb
    return String(a.id ?? '').localeCompare(String(b.id ?? ''))
  })

  const messages: Message[] = []
  let model: string | undefined
  let startedAt = isRecord(data.time) ? toIso(data.time.created) : undefined
  let updatedAt = isRecord(data.time) ? toIso(data.time.updated) : undefined
  const tokens = emptyTokens()
  let sawTokens = false
  let cost = 0
  let sawCost = false

  for (const m of rawMessages) {
    const role = m.role === 'user' ? 'user' : m.role === 'assistant' ? 'assistant' : null
    if (!role) continue
    const mTime = isRecord(m.time) ? m.time : undefined
    const ts = toIso(mTime?.created) ?? toIso(mTime?.completed)
    if (ts) {
      if (!startedAt || ts < startedAt) startedAt = ts
      if (!updatedAt || ts > updatedAt) updatedAt = ts
    }
    const mModel = isRecord(m.model)
      ? cleanModel(m.model.id)
      : cleanModel(m.modelID)
    if (mModel) model = mModel
    const mapped = tokensFromOpenCode(m.tokens)
    if (Object.values(mapped).some((v) => typeof v === 'number')) {
      sawTokens = true
      addTokens(tokens, mapped)
    }
    if (typeof m.cost === 'number' && Number.isFinite(m.cost)) {
      sawCost = true
      cost += m.cost
    }
    const parts: unknown[] = []
    if (typeof m.id === 'string') {
      for (const pf of listJsonFiles(path.join(partsRoot, m.id))) {
        const p = readJsonFile(pf)
        if (isRecord(p)) parts.push(p)
      }
    }
    const text = partsToText(parts)
    const msg = makeMessage(role, text, {
      ts,
      model: role === 'assistant' ? mModel : undefined,
    })
    if (msg) messages.push(msg)
  }

  const meta = makeMeta({
    id: sessionId,
    agent: 'opencode',
    path: filePath,
    cwd: typeof data.directory === 'string' ? data.directory : undefined,
    title:
      typeof data.title === 'string' && data.title.trim()
        ? data.title
        : titleFromText(
          messages.find(
            (m) => m.role === 'user' && !isSyntheticUserText(m.text),
          )?.text,
        ),
    startedAt,
    updatedAt,
    model,
    messageCount: messages.length,
    tokens: sawTokens ? tokens : undefined,
    cost: sawCost ? cost : undefined,
    fallbackTime: fileMtimeIso(filePath),
  })
  return { ...meta, messages }
}

// ---------------------------------------------------------------------------
// SQLite storage layout (opencode >= 2.x), uses built-in node:sqlite if present
// ---------------------------------------------------------------------------

interface SqliteStatement {
  all(...params: unknown[]): Record<string, unknown>[]
  get(...params: unknown[]): Record<string, unknown> | undefined
}
interface SqliteDb {
  prepare(sql: string): SqliteStatement
  close(): void
}
interface SqliteModule {
  DatabaseSync: new (dbPath: string, options?: { readOnly?: boolean }) => SqliteDb
}

let sqliteUnavailableWarned = false

async function openSqlite(dbPath: string): Promise<SqliteDb | null> {
  try {
    // Keep the specifier non-literal so bundlers targeting Node 20 do not
    // rewrite `node:sqlite` (it only exists on Node >= 22.5).
    const specifier = ['node', 'sqlite'].join(':')
    const mod = (await import(specifier)) as unknown as SqliteModule
    return new mod.DatabaseSync(dbPath, { readOnly: true })
  } catch (error) {
    if (!sqliteUnavailableWarned) {
      sqliteUnavailableWarned = true
      warn(
        `cannot read OpenCode SQLite store ${dbPath} (${error instanceof Error ? error.message : String(error)}); upgrade to Node >= 22.5 for node:sqlite or use legacy JSON storage`,
      )
    }
    return null
  }
}

function hasTable(db: SqliteDb, name: string): boolean {
  try {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?")
      .get(name)
    return Boolean(row)
  } catch {
    return false
  }
}

function parseOpenCodeModel(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return undefined
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown
        if (isRecord(parsed)) {
          return cleanModel(parsed.id) ?? cleanModel(parsed.modelID)
        }
      } catch {
        return undefined
      }
    }
    return cleanModel(trimmed)
  }
  if (isRecord(value)) {
    return cleanModel(value.id) ?? cleanModel(value.modelID)
  }
  return undefined
}

interface OpenCodeSqliteMetaRow {
  id: string
  directory: string | null
  title: string | null
  model: string | null
  cost: number | null
  tokens_input: number | null
  tokens_output: number | null
  tokens_cache_read: number | null
  tokens_cache_write: number | null
  time_created: number | null
  time_updated: number | null
  message_count: number
}

async function listSqlite(dbPath: string): Promise<SessionMeta[]> {
  if (!statSync(dbPath, { throwIfNoEntry: false })) return []
  const db = await openSqlite(dbPath)
  if (!db) return []
  try {
    const hasV2 = hasTable(db, 'session_v2')
    const rows: OpenCodeSqliteMetaRow[] = []
    if (hasV2) {
      const counts = new Map<string, number>()
      try {
        for (const row of db
          .prepare(
            "SELECT session_id, COUNT(*) AS c FROM session_message WHERE type IN ('user','assistant') GROUP BY session_id",
          )
          .all()) {
          counts.set(String(row.session_id), Number(row.c))
        }
      } catch (error) {
        warn(
          `${dbPath}: could not count v2 messages (${error instanceof Error ? error.message : String(error)})`,
        )
      }
      for (const row of db
        .prepare(
          `SELECT id, directory, title, model, cost, tokens_input, tokens_output,
                  tokens_cache_read, tokens_cache_write, time_created, time_updated
           FROM session_v2`,
        )
        .all()) {
        rows.push({
          id: String(row.id),
          directory: typeof row.directory === 'string' ? row.directory : null,
          title: typeof row.title === 'string' ? row.title : null,
          model: typeof row.model === 'string' ? row.model : null,
          cost: typeof row.cost === 'number' ? row.cost : null,
          tokens_input:
            typeof row.tokens_input === 'number' ? row.tokens_input : null,
          tokens_output:
            typeof row.tokens_output === 'number' ? row.tokens_output : null,
          tokens_cache_read:
            typeof row.tokens_cache_read === 'number'
              ? row.tokens_cache_read
              : null,
          tokens_cache_write:
            typeof row.tokens_cache_write === 'number'
              ? row.tokens_cache_write
              : null,
          time_created:
            typeof row.time_created === 'number' ? row.time_created : null,
          time_updated:
            typeof row.time_updated === 'number' ? row.time_updated : null,
          message_count: counts.get(String(row.id)) ?? 0,
        })
      }
    }
    if (hasTable(db, 'session')) {
      const v2Ids = new Set(hasV2 ? rows.map((r) => r.id) : [])
      const counts = new Map<string, number>()
      try {
        for (const row of db
          .prepare(
            'SELECT session_id, COUNT(*) AS c FROM message GROUP BY session_id',
          )
          .all()) {
          counts.set(String(row.session_id), Number(row.c))
        }
      } catch {
        // ignore
      }
      for (const row of db
        .prepare(
          `SELECT id, directory, title, model, cost, tokens_input, tokens_output,
                  tokens_cache_read, tokens_cache_write, time_created, time_updated
           FROM session`,
        )
        .all()) {
        const id = String(row.id)
        if (v2Ids.has(id)) continue
        rows.push({
          id,
          directory: typeof row.directory === 'string' ? row.directory : null,
          title: typeof row.title === 'string' ? row.title : null,
          model: typeof row.model === 'string' ? row.model : null,
          cost: typeof row.cost === 'number' ? row.cost : null,
          tokens_input:
            typeof row.tokens_input === 'number' ? row.tokens_input : null,
          tokens_output:
            typeof row.tokens_output === 'number' ? row.tokens_output : null,
          tokens_cache_read:
            typeof row.tokens_cache_read === 'number'
              ? row.tokens_cache_read
              : null,
          tokens_cache_write:
            typeof row.tokens_cache_write === 'number'
              ? row.tokens_cache_write
              : null,
          time_created:
            typeof row.time_created === 'number' ? row.time_created : null,
          time_updated:
            typeof row.time_updated === 'number' ? row.time_updated : null,
          message_count: counts.get(id) ?? 0,
        })
      }
    }

    return rows.map((row) => {
      const tokens: SessionTokens = {
        input: row.tokens_input ?? 0,
        output: row.tokens_output ?? 0,
        cacheRead: row.tokens_cache_read ?? 0,
        cacheWrite: row.tokens_cache_write ?? 0,
      }
      const title = row.title?.trim()
      return makeMeta({
        id: row.id,
        agent: 'opencode',
        path: `${dbPath}#${row.id}`,
        cwd: row.directory ?? undefined,
        title: title || undefined,
        startedAt: toIso(row.time_created),
        updatedAt: toIso(row.time_updated),
        model: parseOpenCodeModel(row.model),
        messageCount: row.message_count,
        tokens,
        cost: row.cost ?? undefined,
        fallbackTime: fileMtimeIso(dbPath),
      })
    })
  } catch (error) {
    warn(
      `${dbPath}: skipped (${error instanceof Error ? error.message : String(error)})`,
    )
    return []
  } finally {
    db.close()
  }
}

function openCodeMessageText(parts: unknown[], fallback?: string): string {
  const pieces: string[] = []
  for (const part of parts) {
    if (!isRecord(part)) continue
    if (part.type === 'text' && typeof part.text === 'string') {
      if (part.text.trim()) pieces.push(part.text)
    } else if (part.type === 'tool') {
      const name = typeof part.tool === 'string' ? part.tool : typeof part.name === 'string' ? part.name : 'tool'
      const state = isRecord(part.state) ? part.state : undefined
      const input = state && 'input' in state ? state.input : undefined
      let output = ''
      if (state && state.output != null) {
        output = contentToText(state.output)
      } else if (state && state.content != null) {
        output = contentToText(state.content)
      }
      pieces.push(
        `[tool:${name}] ${safeJson(input)}${output ? ` -> ${output}` : ''}`,
      )
    }
  }
  if (pieces.length) return pieces.join('\n')
  return fallback ?? ''
}

async function readSqlite(dbPath: string, sessionId: string): Promise<AgentSession> {
  const db = await openSqlite(dbPath)
  if (!db) {
    throw new Error(
      `Cannot read OpenCode SQLite store ${dbPath}: node:sqlite is unavailable`,
    )
  }
  try {
    const hasV2 = hasTable(db, 'session_v2')
    let sessionRow: Record<string, unknown> | undefined
    let source: 'v2' | 'v1' = 'v1'
    if (hasV2) {
      sessionRow = db
        .prepare('SELECT * FROM session_v2 WHERE id = ?')
        .get(sessionId)
      if (sessionRow) source = 'v2'
    }
    if (!sessionRow && hasTable(db, 'session')) {
      sessionRow = db.prepare('SELECT * FROM session WHERE id = ?').get(sessionId)
      if (sessionRow) source = 'v1'
    }
    if (!sessionRow) {
      throw new Error(`OpenCode session not found: ${sessionId}`)
    }

    const messages: Message[] = []
    let model = parseOpenCodeModel(sessionRow.model)

    if (source === 'v2') {
      const rows = db
        .prepare(
          `SELECT id, type, seq, time_created, data FROM session_message
           WHERE session_id = ? AND type IN ('user','assistant')
           ORDER BY seq, time_created, id`,
        )
        .all(sessionId)
      for (const row of rows) {
        const data = safeParse(row.data)
        if (!data) continue
        const role = row.type === 'user' ? 'user' : 'assistant'
        const ts =
          toIso(isRecord(data.time) ? data.time.created : undefined) ??
          toIso(row.time_created)
        const rowModel = parseOpenCodeModel(data.model)
        if (rowModel) model = rowModel
        const parts: unknown[] = []
        for (const partRow of db
          .prepare(
            'SELECT data FROM session_part WHERE message_id = ? ORDER BY ordinal, time_created',
          )
          .all(row.id)) {
          const part = safeParse(partRow.data)
          if (part) parts.push(part)
        }
        const fallback =
          typeof data.text === 'string'
            ? data.text
            : typeof data.content === 'string'
              ? data.content
              : contentToText(data.content)
        const text = openCodeMessageText(parts, fallback)
        const msg = makeMessage(role, text, {
          ts,
          model: role === 'assistant' ? rowModel ?? model : undefined,
        })
        if (msg) messages.push(msg)
      }
    } else {
      const rows = db
        .prepare(
          'SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created, id',
        )
        .all(sessionId)
      for (const row of rows) {
        const data = safeParse(row.data)
        if (!data) continue
        const role =
          data.role === 'user'
            ? 'user'
            : data.role === 'assistant'
              ? 'assistant'
              : null
        if (!role) continue
        const ts =
          toIso(isRecord(data.time) ? data.time.created : undefined) ??
          toIso(row.time_created)
        const rowModel =
          parseOpenCodeModel(data.model) ?? parseOpenCodeModel(data.modelID)
        if (rowModel) model = rowModel
        const parts: unknown[] = []
        for (const partRow of db
          .prepare(
            'SELECT data FROM part WHERE message_id = ? ORDER BY time_created, id',
          )
          .all(row.id)) {
          const part = safeParse(partRow.data)
          if (part) parts.push(part)
        }
        const text = openCodeMessageText(parts)
        const msg = makeMessage(role, text, {
          ts,
          model: role === 'assistant' ? rowModel ?? model : undefined,
        })
        if (msg) messages.push(msg)
      }
    }

    const cost =
      typeof sessionRow.cost === 'number' && sessionRow.cost > 0
        ? sessionRow.cost
        : undefined
    const tokens: SessionTokens = {
      input: Number(sessionRow.tokens_input ?? 0),
      output: Number(sessionRow.tokens_output ?? 0),
      cacheRead: Number(sessionRow.tokens_cache_read ?? 0),
      cacheWrite: Number(sessionRow.tokens_cache_write ?? 0),
    }
    const title =
      typeof sessionRow.title === 'string' && sessionRow.title.trim()
        ? sessionRow.title.trim()
        : undefined
    const meta = makeMeta({
      id: sessionId,
      agent: 'opencode',
      path: `${dbPath}#${sessionId}`,
      cwd:
        typeof sessionRow.directory === 'string'
          ? sessionRow.directory
          : undefined,
      title: title ?? titleFromText(
          messages.find(
            (m) => m.role === 'user' && !isSyntheticUserText(m.text),
          )?.text,
        ),
      startedAt: toIso(sessionRow.time_created),
      updatedAt: toIso(sessionRow.time_updated),
      model,
      messageCount: messages.length,
      tokens,
      cost,
      fallbackTime: fileMtimeIso(dbPath),
    })
    return { ...meta, messages }
  } finally {
    db.close()
  }
}

function safeParse(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'string') return null
  try {
    const parsed = JSON.parse(value) as unknown
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

function legacyStorageDirs(home: string): string[] {
  return [
    path.join(home, '.local', 'share', 'opencode', 'storage'),
    path.join(home, '.config', 'opencode', 'storage'),
  ]
}

function sqliteDbPath(home: string): string {
  return path.join(home, '.local', 'share', 'opencode', 'opencode.db')
}

const opencode: Adapter = {
  id: 'opencode',
  name: 'OpenCode',
  dirs(home: string): string[] {
    return [...legacyStorageDirs(home), sqliteDbPath(home)]
  },
  async list(home: string): Promise<SessionMeta[]> {
    const byId = new Map<string, SessionMeta>()
    for (const dir of legacyStorageDirs(home)) {
      for (const meta of await listLegacy(dir)) {
        byId.set(meta.id, meta)
      }
    }
    for (const meta of await listSqlite(sqliteDbPath(home))) {
      byId.set(meta.id, meta)
    }
    return [...byId.values()]
  },
  async read(sessionPath: string): Promise<AgentSession> {
    const hashIndex = sessionPath.lastIndexOf('#')
    if (hashIndex > 0) {
      const dbPath = sessionPath.slice(0, hashIndex)
      const sessionId = sessionPath.slice(hashIndex + 1)
      if (dbPath.endsWith('.db') && sessionId) {
        return readSqlite(dbPath, sessionId)
      }
    }
    return readLegacy(sessionPath)
  },
}

export default opencode
export { opencode }
