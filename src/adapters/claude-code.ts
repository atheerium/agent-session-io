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

function assistantBlocks(
  content: unknown,
): { messages: Message[]; text: string[] } {
  const messages: Message[] = []
  const text: string[] = []
  if (typeof content === 'string') {
    text.push(content)
    return { messages, text }
  }
  if (!Array.isArray(content)) return { messages, text }
  for (const block of content) {
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') {
      text.push(block.text)
    } else if (block.type === 'tool_use') {
      const name = typeof block.name === 'string' ? block.name : 'tool'
      messages.push({
        role: 'tool',
        text: `[tool:${name}] ${safeJson(block.input)}`,
      })
    }
  }
  return { messages, text }
}

function userBlocks(content: unknown): Message[] {
  const out: Message[] = []
  if (typeof content === 'string') {
    const m = makeMessage('user', content)
    if (m) out.push(m)
    return out
  }
  if (!Array.isArray(content)) return out
  let pending: string[] = []
  const flush = () => {
    if (pending.length) {
      const m = makeMessage('user', pending.join('\n'))
      if (m) out.push(m)
      pending = []
    }
  }
  for (const block of content) {
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') {
      pending.push(block.text)
    } else if (block.type === 'tool_result') {
      flush()
      const resultText =
        typeof block.content === 'string'
          ? block.content
          : Array.isArray(block.content)
            ? block.content
                .map((c) =>
                  isRecord(c) && typeof c.text === 'string' ? c.text : '',
                )
                .filter(Boolean)
                .join('\n')
            : ''
      const m = makeMessage('tool', resultText)
      if (m) out.push(m)
    }
  }
  flush()
  return out
}

interface ClaudeScan {
  session: AgentSession | null
  meta: SessionMeta | null
  parseError?: string
}

async function scanFile(filePath: string, full: boolean): Promise<ClaudeScan> {
  const fileId = path.basename(filePath).replace(/\.jsonl$/i, '')
  let sessionId = fileId
  let cwd: string | undefined
  let title: string | undefined
  let firstUser: string | undefined
  let model: string | undefined
  let startedAt: string | undefined
  let updatedAt: string | undefined
  let cost: number | undefined
  let validRecords = 0
  let badLines = 0
  let sawUsage = false
  let messageCount = 0
  const tokens = emptyTokens()
  const seenUsage = new Set<string>()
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
      if (typeof record.cwd === 'string' && !cwd) cwd = record.cwd
      if (typeof record.sessionId === 'string' && record.sessionId) {
        sessionId = record.sessionId
      }
      if (
        record.type === 'summary' &&
        typeof record.summary === 'string' &&
        !title
      ) {
        title = record.summary
      }
      if (
        record.type === 'cost-state' &&
        typeof record.totalCostUSD === 'number'
      ) {
        cost = record.totalCostUSD
      }

      if (record.type === 'user' && isRecord(record.message)) {
        const added = userBlocks(record.message.content)
        for (const msg of added) {
          if (msg.ts === undefined && ts) msg.ts = ts
          if (
            !firstUser &&
            msg.role === 'user' &&
            !isSyntheticUserText(msg.text)
          ) {
            firstUser = msg.text
          }
          messageCount++
          if (full) messages.push(msg)
        }
      } else if (record.type === 'assistant' && isRecord(record.message)) {
        const msgObj = record.message
        const msgModel = cleanModel(msgObj.model)
        if (msgModel) {
          model = msgModel
        }
        if (isRecord(msgObj.usage)) {
          const usageKey =
            typeof msgObj.id === 'string'
              ? msgObj.id
              : typeof record.uuid === 'string'
                ? record.uuid
                : undefined
          if (!usageKey || !seenUsage.has(usageKey)) {
            if (usageKey) seenUsage.add(usageKey)
            sawUsage = true
            addTokens(tokens, {
              input:
                typeof msgObj.usage.input_tokens === 'number'
                  ? msgObj.usage.input_tokens
                  : undefined,
              output:
                typeof msgObj.usage.output_tokens === 'number'
                  ? msgObj.usage.output_tokens
                  : undefined,
              cacheRead:
                typeof msgObj.usage.cache_read_input_tokens === 'number'
                  ? msgObj.usage.cache_read_input_tokens
                  : undefined,
              cacheWrite:
                typeof msgObj.usage.cache_creation_input_tokens === 'number'
                  ? msgObj.usage.cache_creation_input_tokens
                  : undefined,
            })
          }
        }
        const { messages: toolMessages, text } = assistantBlocks(
          msgObj.content,
        )
        const assistantText = text.join('\n')
        const assistantMsg = makeMessage('assistant', assistantText, {
          ts,
          model: msgModel,
        })
        if (assistantMsg) {
          messageCount++
          if (full) messages.push(assistantMsg)
        }
        for (const toolMsg of toolMessages) {
          if (ts) toolMsg.ts = ts
          if (msgModel) toolMsg.model = msgModel
          messageCount++
          if (full) messages.push(toolMsg)
        }
      } else if (
        record.type === 'system' &&
        typeof record.content === 'string' &&
        record.content.trim()
      ) {
        const sys = makeMessage('system', record.content, { ts })
        if (sys) {
          messageCount++
          if (full) messages.push(sys)
        }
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

  const fallbackTime = fileMtimeIso(filePath)
  const resolvedTitle = title ?? titleFromText(firstUser)
  const meta = makeMeta({
    id: sessionId,
    agent: 'claude-code',
    path: filePath,
    cwd,
    title: resolvedTitle,
    startedAt,
    updatedAt,
    model,
    messageCount,
    tokens: sawUsage ? tokens : undefined,
    cost,
    fallbackTime,
  })
  if (!full) return { meta, session: null }
  return { meta, session: { ...meta, messages } }
}

const claudeCode: Adapter = {
  id: 'claude-code',
  name: 'Claude Code',
  dirs(home: string): string[] {
    return [path.join(home, '.claude', 'projects')]
  },
  async list(home: string): Promise<SessionMeta[]> {
    const out: SessionMeta[] = []
    for (const dir of claudeCode.dirs(home)) {
      const files = walkFiles(dir, (name) => name.endsWith('.jsonl'), 5)
      for (const file of files) {
        const result = await scanFile(file, false)
        if (result.meta) {
          out.push(result.meta)
        } else {
          warn(`${file}: skipped (${result.parseError ?? 'unparseable'})`)
        }
      }
    }
    return out
  },
  async read(filePath: string): Promise<AgentSession> {
    const result = await scanFile(filePath, true)
    if (!result.session) {
      throw new Error(
        `Failed to parse Claude Code session ${filePath}: ${result.parseError ?? 'unknown error'}`,
      )
    }
    return result.session
  },
}

export default claudeCode
export { claudeCode }
