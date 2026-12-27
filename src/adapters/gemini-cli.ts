import { readFileSync } from 'node:fs'
import path from 'node:path'
import type {
  Adapter,
  AgentSession,
  Message,
  SessionMeta,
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
  readLines,
  safeJson,
  titleFromText,
  toIso,
  warn,
  walkFiles,
} from '../util.js'

interface GeminiScan {
  session: AgentSession | null
  meta: SessionMeta | null
  parseError?: string
}

/**
 * Gemini CLI writes JSONL under ~/.gemini/tmp/<projectHash>/chats/
 * (legacy versions wrote a single JSON object). Records are metadata,
 * messages, and occasional $rewindTo / $patch / $set control records.
 */
async function scanRecords(
  records: Iterable<unknown>,
  filePath: string,
  full: boolean,
): Promise<GeminiScan> {
  const baseName = path.basename(filePath).replace(/\.(jsonl?|json)$/i, '')
  let sessionId = baseName
  let projectHash: string | undefined
  let summary: string | undefined
  let directories: string[] | undefined
  let startedAt: string | undefined
  let updatedAt: string | undefined
  let model: string | undefined
  let firstUser: string | undefined
  let validRecords = 0
  let sawTokens = false
  const tokens = emptyTokens()
  const messageList: Array<{
    id?: string
    role: 'user' | 'assistant' | 'system'
    ts?: string
    text: string
    model?: string
  }> = []

  const applyMessage = (record: Record<string, unknown>): void => {
    const type = record.type
    const role = type === 'user' ? 'user' : type === 'gemini' ? 'assistant' : null
    if (!role) return
    const ts = toIso(record.timestamp)
    if (ts) {
      if (!startedAt || ts < startedAt) startedAt = ts
      if (!updatedAt || ts > updatedAt) updatedAt = ts
    }
    if (role === 'assistant') {
      const m = cleanModel(record.model)
      if (m) model = m
      if (isRecord(record.tokens)) {
        sawTokens = true
        addTokens(tokens, {
          input:
            typeof record.tokens.input === 'number'
              ? record.tokens.input
              : undefined,
          output:
            typeof record.tokens.output === 'number'
              ? record.tokens.output
              : undefined,
          cacheRead:
            typeof record.tokens.cached === 'number'
              ? record.tokens.cached
              : undefined,
        })
      }
    }
    const textParts: string[] = []
    const content = record.content
    if (typeof content === 'string') {
      textParts.push(content)
    } else if (Array.isArray(content)) {
      textParts.push(contentToText(content))
    }
    if (role === 'assistant' && Array.isArray(record.toolCalls)) {
      for (const tc of record.toolCalls) {
        if (!isRecord(tc)) continue
        const name = typeof tc.name === 'string' ? tc.name : 'tool'
        const args = tc.args ?? tc.arguments
        const result =
          typeof tc.result === 'string'
            ? tc.result
            : tc.result != null
              ? contentToText(tc.result) || safeJson(tc.result)
              : ''
        textParts.push(
          `[tool:${name}] ${safeJson(args)}${result ? ` -> ${result}` : ''}`,
        )
      }
    }
    const text = textParts.filter(Boolean).join('\n')
    if (!text.trim()) return
    if (role === 'user' && !firstUser && !isSyntheticUserText(text)) {
      firstUser = text
    }
    messageList.push({
      id: typeof record.id === 'string' ? record.id : undefined,
      role,
      ts,
      text: full ? text : '',
      model: role === 'assistant' ? model : undefined,
    })
  }

  for (const record of records) {
    if (!isRecord(record)) continue
    validRecords++
    // Control records
    if (typeof record.$rewindTo === 'string') {
      const target = record.$rewindTo
      const idx = messageList.findIndex((m) => m.id === target)
      if (idx !== -1) messageList.splice(idx)
      else messageList.length = 0
      continue
    }
    if (isRecord(record.$patch)) {
      const patch = record.$patch
      if (full && typeof patch.id === 'string') {
        const target = messageList.find((m) => m.id === patch.id)
        if (target) {
          if (typeof patch.content === 'string') target.text = patch.content
          else if (patch.content !== undefined) {
            target.text = contentToText(patch.content)
          }
        }
      }
      continue
    }
    if (isRecord(record.$set)) {
      const set = record.$set
      if (typeof set.sessionId === 'string') sessionId = set.sessionId
      if (typeof set.projectHash === 'string') projectHash = set.projectHash
      if (typeof set.summary === 'string') summary = set.summary
      if (Array.isArray(set.directories)) {
        directories = set.directories.filter(
          (d): d is string => typeof d === 'string',
        )
      }
      if (Array.isArray(set.messages) && full) {
        messageList.length = 0
        for (const msg of set.messages) {
          if (isRecord(msg) && typeof msg.id === 'string') applyMessage(msg)
        }
      }
      continue
    }
    // Metadata record
    if (
      typeof record.sessionId === 'string' &&
      typeof record.projectHash === 'string' &&
      typeof record.id !== 'string'
    ) {
      sessionId = record.sessionId
      projectHash = record.projectHash
      if (typeof record.summary === 'string') summary = record.summary
      if (Array.isArray(record.directories)) {
        directories = record.directories.filter(
          (d): d is string => typeof d === 'string',
        )
      }
      const start = toIso(record.startTime)
      const upd = toIso(record.lastUpdated)
      if (start) {
        if (!startedAt || start < startedAt) startedAt = start
        if (!updatedAt || start > updatedAt) updatedAt = start
      }
      if (upd) {
        if (!updatedAt || upd > updatedAt) updatedAt = upd
      }
      continue
    }
    // Message record
    if (typeof record.id === 'string' && typeof record.type === 'string') {
      applyMessage(record)
    }
  }

  if (validRecords === 0) {
    return { session: null, meta: null, parseError: 'empty file' }
  }

  const messages: Message[] = full
    ? messageList
        .map((m) =>
          makeMessage(m.role, m.text, { ts: m.ts, model: m.model }),
        )
        .filter((m): m is Message => m !== null)
    : []

  const meta = makeMeta({
    id: sessionId,
    agent: 'gemini-cli',
    path: filePath,
    cwd: directories?.[0],
    title: summary ?? titleFromText(firstUser),
    startedAt,
    updatedAt,
    model,
    messageCount: messageList.length,
    tokens: sawTokens ? tokens : undefined,
    fallbackTime: fileMtimeIso(filePath),
  })

  if (!full) return { meta, session: null }
  return { meta, session: { ...meta, messages } }
}

async function scanFile(filePath: string, full: boolean): Promise<GeminiScan> {
  if (filePath.endsWith('.json')) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
      if (isRecord(parsed) && Array.isArray(parsed.messages)) {
        const records: unknown[] = [parsed, ...parsed.messages]
        return scanRecords(records, filePath, full)
      }
      return { session: null, meta: null, parseError: 'unsupported JSON shape' }
    } catch (error) {
      return {
        session: null,
        meta: null,
        parseError: error instanceof Error ? error.message : String(error),
      }
    }
  }
  const records: unknown[] = []
  let badLines = 0
  try {
    for await (const line of readLines(filePath)) {
      try {
        records.push(JSON.parse(line))
      } catch {
        badLines++
      }
    }
  } catch (error) {
    return {
      session: null,
      meta: null,
      parseError: error instanceof Error ? error.message : String(error),
    }
  }
  if (records.length === 0) {
    return {
      session: null,
      meta: null,
      parseError:
        badLines > 0 ? `no valid JSON records (${badLines} bad lines)` : 'empty file',
    }
  }
  if (badLines > 0) {
    warn(`${filePath}: skipped ${badLines} unparseable line(s)`)
  }
  return scanRecords(records, filePath, full)
}

const geminiCli: Adapter = {
  id: 'gemini-cli',
  name: 'Gemini CLI',
  dirs(home: string): string[] {
    return [path.join(home, '.gemini', 'tmp')]
  },
  async list(home: string): Promise<SessionMeta[]> {
    const out: SessionMeta[] = []
    for (const dir of geminiCli.dirs(home)) {
      const files = walkFiles(
        dir,
        (name) => name.endsWith('.jsonl') || name.endsWith('.json'),
        5,
      ).filter((f) => f.includes(`${path.sep}chats${path.sep}`))
      for (const file of files) {
        const result = await scanFile(file, false)
        if (result.meta) out.push(result.meta)
        else warn(`${file}: skipped (${result.parseError ?? 'unparseable'})`)
      }
    }
    return out
  },
  async read(filePath: string): Promise<AgentSession> {
    const result = await scanFile(filePath, true)
    if (!result.session) {
      throw new Error(
        `Failed to parse Gemini CLI session ${filePath}: ${result.parseError ?? 'unknown error'}`,
      )
    }
    return result.session
  },
}

export default geminiCli
export { geminiCli }
