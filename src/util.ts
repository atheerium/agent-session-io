import { createReadStream, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import type {
  Message,
  MessageRole,
  SessionMeta,
  SessionTokens,
} from './types.js'

const warned = new Set<string>()

export function warn(message: string): void {
  if (warned.has(message)) return
  warned.add(message)
  process.stderr.write(`agent-session-io: warning: ${message}\n`)
}

/** Clears the de-duplication cache used by warn(). Useful in tests. */
export function resetWarnings(): void {
  warned.clear()
}

export function resolveHome(home?: string): string {
  return path.resolve(home ?? process.env.HOME ?? homedir())
}

export function toIso(value: unknown): string | undefined {
  if (value == null || value === '') return undefined
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value.toISOString()
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Heuristic: values below 1e12 are unix seconds, above are milliseconds.
    const ms = value > 0 && value < 1e12 ? value * 1000 : value
    const d = new Date(ms)
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString()
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return undefined
    if (/^\d+$/.test(trimmed)) return toIso(Number(trimmed))
    const d = new Date(trimmed)
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString()
  }
  return undefined
}

const SINCE_UNITS: Record<string, number> = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 7 * 86_400_000,
  mo: 30 * 86_400_000,
  y: 365 * 86_400_000,
}

/**
 * Parses a `since` value into an epoch timestamp in milliseconds.
 * Accepts Date, epoch ms, durations ("30d", "12h", "2w", "3mo", "1y"), and dates.
 */
export function parseSince(since?: string | Date | number): number | undefined {
  if (since == null) return undefined
  if (since instanceof Date) return since.getTime()
  if (typeof since === 'number') return since
  const trimmed = since.trim()
  if (!trimmed) return undefined
  const m = /^(\d+)\s*(ms|s|m|h|d|w|mo|y)?$/i.exec(trimmed)
  if (m) {
    const amount = Number(m[1])
    const unit = (m[2] ?? 'd').toLowerCase()
    return Date.now() - amount * (SINCE_UNITS[unit] ?? 86_400_000)
  }
  const d = new Date(trimmed)
  if (!Number.isNaN(d.getTime())) return d.getTime()
  return undefined
}

/** True for injected wrapper messages that should not become a session title. */
export function isSyntheticUserText(text: string | undefined): boolean {
  if (!text) return false
  const trimmed = text.trimStart()
  return (
    trimmed.startsWith('<environment_context>') ||
    trimmed.startsWith('<local-command-caveat>') ||
    trimmed.startsWith('<command-name>') ||
    trimmed.startsWith('<command-message>') ||
    trimmed.startsWith('<user_instructions>')
  )
}

export function titleFromText(
  text: string | undefined,
  max = 80,
): string | undefined {
  if (!text) return undefined
  const clean = text.replace(/\s+/g, ' ').trim()
  if (!clean) return undefined
  return clean.length > max
    ? `${clean.slice(0, max - 1).trimEnd()}…`
    : clean
}

export function emptyTokens(): Required<SessionTokens> {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
}

export function addTokens(
  target: Required<SessionTokens>,
  value: Partial<SessionTokens> | undefined,
): void {
  if (!value) return
  if (typeof value.input === 'number' && Number.isFinite(value.input)) {
    target.input += value.input
  }
  if (typeof value.output === 'number' && Number.isFinite(value.output)) {
    target.output += value.output
  }
  if (typeof value.cacheRead === 'number' && Number.isFinite(value.cacheRead)) {
    target.cacheRead += value.cacheRead
  }
  if (
    typeof value.cacheWrite === 'number' &&
    Number.isFinite(value.cacheWrite)
  ) {
    target.cacheWrite += value.cacheWrite
  }
}

export function hasTokens(tokens: SessionTokens): boolean {
  return Boolean(
    tokens.input || tokens.output || tokens.cacheRead || tokens.cacheWrite,
  )
}

export async function* readLines(filePath: string): AsyncGenerator<string> {
  const stream = createReadStream(filePath, { encoding: 'utf8' })
  const rl = createInterface({ input: stream, crlfDelay: Infinity })
  try {
    for await (const line of rl) {
      if (line.trim()) yield line
    }
  } finally {
    rl.close()
    stream.destroy()
  }
}

export function walkFiles(
  dir: string,
  predicate: (name: string, fullPath: string) => boolean,
  maxDepth = 6,
): string[] {
  const out: string[] = []
  const walk = (current: string, depth: number): void => {
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        if (depth < maxDepth) walk(full, depth + 1)
      } else if (entry.isFile() && predicate(entry.name, full)) {
        out.push(full)
      }
    }
  }
  walk(dir, 0)
  return out
}

export function fileMtimeIso(filePath: string): string | undefined {
  try {
    return statSync(filePath).mtime.toISOString()
  } catch {
    return undefined
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function safeJson(value: unknown, max = 2000): string {
  let text: string
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value)
  } catch {
    text = String(value)
  }
  if (text == null) return ''
  if (text.length <= max) return text
  return `${text.slice(0, max)}…`
}

/** Extracts plain text from a string or an array of content blocks. */
export function contentToText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const block of content) {
      const text = blockToText(block)
      if (text) parts.push(text)
    }
    return parts.join('\n')
  }
  if (isRecord(content)) {
    const text = blockToText(content)
    if (text) return text
  }
  return ''
}

function blockToText(block: unknown): string {
  if (typeof block === 'string') return block
  if (!isRecord(block)) return ''
  if (typeof block.text === 'string') return block.text
  if (typeof block.content === 'string') return block.content
  if (Array.isArray(block.content)) return contentToText(block.content)
  return ''
}

export function makeMeta(input: {
  id: string
  agent: string
  path: string
  cwd?: string
  title?: string
  startedAt?: string
  updatedAt?: string
  model?: string
  messageCount: number
  tokens?: SessionTokens
  cost?: number
  fallbackTime?: string
}): SessionMeta {
  const fallback = input.fallbackTime ?? new Date(0).toISOString()
  const startedAt = input.startedAt ?? input.updatedAt ?? fallback
  const updatedAt = input.updatedAt ?? input.startedAt ?? fallback
  const meta: SessionMeta = {
    id: input.id,
    agent: input.agent,
    path: input.path,
    startedAt,
    updatedAt,
    messageCount: input.messageCount,
  }
  if (input.cwd) meta.cwd = input.cwd
  if (input.title) meta.title = input.title
  if (input.model) meta.model = input.model
  if (input.tokens && hasTokens(input.tokens)) meta.tokens = input.tokens
  else if (input.tokens) meta.tokens = input.tokens
  if (typeof input.cost === 'number' && Number.isFinite(input.cost) && input.cost > 0) {
    meta.cost = input.cost
  }
  return meta
}

export function makeMessage(
  role: MessageRole,
  text: string,
  extra?: { ts?: string; model?: string },
): Message | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  const message: Message = { role, text: trimmed }
  if (extra?.ts) message.ts = extra.ts
  if (extra?.model) message.model = extra.model
  return message
}

export function cleanModel(model: unknown): string | undefined {
  if (typeof model !== 'string') return undefined
  const trimmed = model.trim()
  if (!trimmed || trimmed === '<synthetic>' || trimmed === 'unknown') {
    return undefined
  }
  return trimmed
}
