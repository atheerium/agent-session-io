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

function piUsage(usage: Record<string, unknown>): {
  tokens: Partial<SessionTokens>
  cost?: number
} {
  const tokens: Partial<SessionTokens> = {
    input: typeof usage.input === 'number' ? usage.input : undefined,
    output: typeof usage.output === 'number' ? usage.output : undefined,
    cacheRead:
      typeof usage.cacheRead === 'number' ? usage.cacheRead : undefined,
    cacheWrite:
      typeof usage.cacheWrite === 'number' ? usage.cacheWrite : undefined,
  }
  let cost: number | undefined
  if (typeof usage.cost === 'number') cost = usage.cost
  else if (isRecord(usage.cost) && typeof usage.cost.total === 'number') {
    cost = usage.cost.total
  }
  return { tokens, cost }
}

function piMessageBlocks(
  content: unknown,
  role: 'user' | 'assistant' | 'tool' | 'system',
): { texts: string[]; tools: Message[] } {
  const texts: string[] = []
  const tools: Message[] = []
  if (typeof content === 'string') {
    texts.push(content)
    return { texts, tools }
  }
  if (!Array.isArray(content)) return { texts, tools }
  for (const block of content) {
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') {
      texts.push(block.text)
    } else if (block.type === 'toolCall') {
      const name = typeof block.name === 'string' ? block.name : 'tool'
      tools.push({
        role: 'tool',
        text: `[tool:${name}] ${safeJson(block.arguments)}`,
      })
    } else if (block.type === 'thinking') {
      // Skip model reasoning; not part of the visible transcript.
    }
  }
  if (role === 'tool') {
    // toolResult content is usually [{type:"text", text}]
    const text = contentToText(content)
    if (text) texts.push(text)
  }
  return { texts, tools }
}

interface PiScan {
  session: AgentSession | null
  meta: SessionMeta | null
  parseError?: string
}

async function scanFile(filePath: string, full: boolean): Promise<PiScan> {
  const baseName = path.basename(filePath).replace(/\.jsonl$/i, '')
  // Filename: 2026-09-21T14-46-34-820Z_<uuid>.jsonl
  const idMatch = /_([0-9a-f-]{36})$/i.exec(baseName)
  let sessionId = idMatch?.[1] ?? baseName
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
  let cost = 0
  let sawCost = false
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
      if (record.type === 'session') {
        if (typeof record.id === 'string' && record.id) sessionId = record.id
        if (typeof record.cwd === 'string') cwd = record.cwd
        const hts = toIso(record.timestamp)
        if (hts) {
          if (!startedAt || hts < startedAt) startedAt = hts
          if (!updatedAt || hts > updatedAt) updatedAt = hts
        }
      } else if (record.type === 'model_change') {
        const m = cleanModel(record.modelId)
        if (m) model = m
      } else if (record.type === 'message' && isRecord(record.message)) {
        const m = record.message
        const mTs = toIso(m.timestamp) ?? ts
        if (mTs) {
          if (!startedAt || mTs < startedAt) startedAt = mTs
          if (!updatedAt || mTs > updatedAt) updatedAt = mTs
        }
        const rawRole = m.role
        const role =
          rawRole === 'user'
            ? 'user'
            : rawRole === 'assistant'
              ? 'assistant'
              : rawRole === 'toolResult' || rawRole === 'tool'
                ? 'tool'
                : rawRole === 'system'
                  ? 'system'
                  : null
        if (!role) continue
        const mModel = cleanModel(m.model)
        if (mModel) {
          model = mModel
        }
        if (role === 'assistant' && isRecord(m.usage)) {
          sawUsage = true
          const { tokens: mapped, cost: msgCost } = piUsage(m.usage)
          addTokens(tokens, mapped)
          if (typeof msgCost === 'number' && Number.isFinite(msgCost)) {
            sawCost = true
            cost += msgCost
          }
        }
        if (role === 'tool' || role === 'user') {
          const text =
            role === 'tool'
              ? contentToText(m.content) ||
                (typeof m.content === 'string' ? m.content : '')
              : contentToText(m.content)
          const msg = makeMessage(role, text, { ts: mTs })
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
          continue
        }
        const { texts, tools } = piMessageBlocks(m.content, role)
        const text = texts.join('\n')
        const msg = makeMessage(role, text, {
          ts: mTs,
          model: role === 'assistant' ? mModel ?? model : undefined,
        })
        if (msg) {
          messageCount++
          if (full) messages.push(msg)
        }
        for (const toolMsg of tools) {
          if (mTs) toolMsg.ts = mTs
          if (role === 'assistant' && mModel) toolMsg.model = mModel
          messageCount++
          if (full) messages.push(toolMsg)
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

  const meta = makeMeta({
    id: sessionId,
    agent: 'pi',
    path: filePath,
    cwd,
    title: titleFromText(firstUser),
    startedAt,
    updatedAt,
    model,
    messageCount,
    tokens: sawUsage ? tokens : undefined,
    cost: sawCost ? cost : undefined,
    fallbackTime: fileMtimeIso(filePath),
  })
  if (!full) return { meta, session: null }
  return { meta, session: { ...meta, messages } }
}

const pi: Adapter = {
  id: 'pi',
  name: 'pi',
  dirs(home: string): string[] {
    return [path.join(home, '.pi', 'agent', 'sessions')]
  },
  async list(home: string): Promise<SessionMeta[]> {
    const out: SessionMeta[] = []
    for (const dir of pi.dirs(home)) {
      const files = walkFiles(dir, (name) => name.endsWith('.jsonl'), 4)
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
        `Failed to parse pi session ${filePath}: ${result.parseError ?? 'unknown error'}`,
      )
    }
    return result.session
  },
}

export default pi
export { pi }
