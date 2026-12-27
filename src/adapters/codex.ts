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
  readLines,
  safeJson,
  titleFromText,
  toIso,
  warn,
  walkFiles,
} from '../util.js'

function mapUsage(usage: Record<string, unknown>): Partial<SessionTokens> {
  return {
    input:
      typeof usage.input_tokens === 'number' ? usage.input_tokens : undefined,
    output:
      typeof usage.output_tokens === 'number' ? usage.output_tokens : undefined,
    cacheRead:
      typeof usage.cached_input_tokens === 'number'
        ? usage.cached_input_tokens
        : undefined,
    cacheWrite:
      typeof usage.cache_write_input_tokens === 'number'
        ? usage.cache_write_input_tokens
        : undefined,
  }
}

function roleForCodex(role: unknown): 'user' | 'assistant' | 'system' | null {
  if (role === 'user') return 'user'
  if (role === 'assistant') return 'assistant'
  if (role === 'developer' || role === 'system') return 'system'
  return null
}

async function scanFile(
  filePath: string,
  full: boolean,
): Promise<{ session: AgentSession | null; meta: SessionMeta | null; parseError?: string }> {
  const baseName = path.basename(filePath).replace(/\.jsonl$/i, '')
  const uuidMatch =
    /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(
      baseName,
    )
  let sessionId = uuidMatch?.[1] ?? baseName
  let cwd: string | undefined
  let title: string | undefined
  let firstUser: string | undefined
  let model: string | undefined
  let startedAt: string | undefined
  let updatedAt: string | undefined
  let validRecords = 0
  let badLines = 0
  let sawUsage = false
  let messageCount = 0
  const tokens = emptyTokens()
  const messages: Message[] = []

  try {
    for await (const line of readLines(filePath)) {
      let record: unknown
      try {
        record = JSON.parse(line)
      } catch {
        badLines++
        continue
      }
      if (!isRecord(record)) continue
      validRecords++
      const ts = toIso(record.timestamp)
      if (ts) {
        if (!startedAt || ts < startedAt) startedAt = ts
        if (!updatedAt || ts > updatedAt) updatedAt = ts
      }
      const payload = isRecord(record.payload) ? record.payload : undefined
      if (!payload) continue

      if (record.type === 'session_meta') {
        const metaId =
          typeof payload.session_id === 'string' && payload.session_id
            ? payload.session_id
            : typeof payload.id === 'string'
              ? payload.id
              : undefined
        if (metaId) sessionId = metaId
        if (typeof payload.cwd === 'string') cwd = payload.cwd
        const metaTs = toIso(payload.timestamp)
        if (metaTs) {
          if (!startedAt || metaTs < startedAt) startedAt = metaTs
          if (!updatedAt || metaTs > updatedAt) updatedAt = metaTs
        }
      } else if (record.type === 'turn_context') {
        const turnModel = cleanModel(payload.model)
        if (turnModel) model = turnModel
      } else if (
        record.type === 'response_item' &&
        payload.type === 'message'
      ) {
        const role = roleForCodex(payload.role)
        if (!role) continue
        const text = contentToText(payload.content)
        const msg = makeMessage(role, text, { ts, model })
        if (!msg) continue
        if (
          role === 'user' &&
          !firstUser &&
          !isSyntheticUserText(msg.text)
        ) {
          firstUser = msg.text
        }
        messageCount++
        if (full) messages.push(msg)
      } else if (
        record.type === 'response_item' &&
        payload.type === 'function_call'
      ) {
        const name = typeof payload.name === 'string' ? payload.name : 'tool'
        const msg = makeMessage(
          'tool',
          `[tool:${name}] ${safeJson(payload.arguments)}`,
          { ts },
        )
        if (msg) {
          messageCount++
          if (full) messages.push(msg)
        }
      } else if (
        record.type === 'response_item' &&
        payload.type === 'function_call_output'
      ) {
        const output =
          typeof payload.output === 'string'
            ? payload.output
            : contentToText(payload.output)
        const msg = makeMessage('tool', output, { ts })
        if (msg) {
          messageCount++
          if (full) messages.push(msg)
        }
      } else if (record.type === 'token_usage_record') {
        const usage = isRecord(payload.thread_token_usage)
          ? payload.thread_token_usage
          : isRecord(payload.usage)
            ? payload.usage
            : undefined
        if (usage) {
          sawUsage = true
          // thread_token_usage is cumulative; overwrite rather than sum.
          if (isRecord(payload.thread_token_usage)) {
            const mapped = mapUsage(payload.thread_token_usage)
            tokens.input = mapped.input ?? 0
            tokens.output = mapped.output ?? 0
            tokens.cacheRead = mapped.cacheRead ?? 0
            tokens.cacheWrite = mapped.cacheWrite ?? 0
          } else {
            addTokens(tokens, mapUsage(usage))
          }
        }
        const usageModel = cleanModel(payload.model)
        if (usageModel) model = usageModel
      }
    }
  } catch (error) {
    return {
      session: null,
      meta: null,
      parseError: error instanceof Error ? error.message : String(error),
    }
  }

  if (validRecords === 0) {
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

  const meta = makeMeta({
    id: sessionId,
    agent: 'codex',
    path: filePath,
    cwd,
    title: titleFromText(firstUser),
    startedAt,
    updatedAt,
    model,
    messageCount,
    tokens: sawUsage ? tokens : undefined,
    fallbackTime: fileMtimeIso(filePath),
  })
  if (!full) return { meta, session: null }
  return { meta, session: { ...meta, messages } }
}

const codex: Adapter = {
  id: 'codex',
  name: 'Codex',
  dirs(home: string): string[] {
    return [path.join(home, '.codex', 'sessions')]
  },
  async list(home: string): Promise<SessionMeta[]> {
    const out: SessionMeta[] = []
    for (const dir of codex.dirs(home)) {
      const files = walkFiles(dir, (name) => name.endsWith('.jsonl'), 6)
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
        `Failed to parse Codex session ${filePath}: ${result.parseError ?? 'unknown error'}`,
      )
    }
    return result.session
  },
}

export default codex
export { codex }
