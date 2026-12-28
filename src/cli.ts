#!/usr/bin/env node
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import {
  listAgents,
  listSessions,
  parseSince,
  readSession,
  searchSessions,
  sessionStats,
} from './index.js'
import type { AgentSession, StatsBucket } from './types.js'

const BOOLEAN_FLAGS = new Set(['json', 'help', 'version', 'regex'])

interface ParsedArgs {
  command: string | undefined
  positionals: string[]
  flags: Record<string, string | boolean>
}

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = []
  const flags: Record<string, string | boolean> = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === undefined) continue
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1))
      break
    }
    if (arg === '-h') {
      flags.help = true
      continue
    }
    if (arg.startsWith('--')) {
      const body = arg.slice(2)
      const eq = body.indexOf('=')
      if (eq !== -1) {
        flags[body.slice(0, eq)] = body.slice(eq + 1)
      } else if (BOOLEAN_FLAGS.has(body)) {
        flags[body] = true
      } else {
        const next = argv[i + 1]
        if (next === undefined || next.startsWith('--')) {
          flags[body] = true
        } else {
          flags[body] = next
          i++
        }
      }
    } else {
      positionals.push(arg)
    }
  }
  const command = positionals.shift()
  return { command, positionals, flags }
}

function flagString(
  flags: Record<string, string | boolean>,
  name: string,
): string | undefined {
  const value = flags[name]
  return typeof value === 'string' ? value : undefined
}

function flagBool(
  flags: Record<string, string | boolean>,
  name: string,
): boolean {
  return flags[name] === true || flags[name] === 'true'
}

function parseIntFlag(
  flags: Record<string, string | boolean>,
  name: string,
  fallback?: number,
): number | undefined {
  const raw = flagString(flags, name)
  if (raw === undefined) return fallback
  const n = Number(raw)
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`--${name} must be a positive integer (got "${raw}")`)
  }
  return n
}

function validateSince(since: string | undefined): string | undefined {
  if (since === undefined) return undefined
  if (parseSince(since) === undefined) {
    throw new Error(
      `Invalid --since value "${since}". Use e.g. 30d, 12h, 2w, 3mo or an ISO date.`,
    )
  }
  return since
}

function pad(value: string, width: number): string {
  return value.length >= width ? value : value + ' '.repeat(width - value.length)
}

function formatNumber(n: number): string {
  return n.toLocaleString('en-US')
}

function formatCost(cost: number): string {
  return `$${cost.toFixed(4)}`
}

function formatTokens(tokens: {
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
}): string {
  return [
    `input=${formatNumber(tokens.input ?? 0)}`,
    `output=${formatNumber(tokens.output ?? 0)}`,
    `cacheRead=${formatNumber(tokens.cacheRead ?? 0)}`,
    `cacheWrite=${formatNumber(tokens.cacheWrite ?? 0)}`,
  ].join(' ')
}

function printHelp(): void {
  process.stdout.write(`agent-session-io - read sessions from every coding agent

Usage:
  agent-session-io list [--agent <id>] [--since 30d] [--limit N] [--json]
  agent-session-io show <id|path> [--last N] [--json]
  agent-session-io export <id|path> --format md|json|html [--out file]
  agent-session-io search "<text>" [--regex] [--limit 20] [--agent <id>] [--since 30d] [--json]
  agent-session-io stats [--since 30d] [--json]
  agent-session-io agents [--json]

Global options:
  --home <dir>   override $HOME (use a fixture or alternate home directory)
  --help         show this help
  --version      print version

Agents: ${listAgents()
    .map((a) => a.id)
    .join(', ')}
`)
}

async function cmdList(flags: Record<string, string | boolean>): Promise<void> {
  const sessions = await listSessions({
    home: flagString(flags, 'home'),
    agent: flagString(flags, 'agent'),
    since: validateSince(flagString(flags, 'since')),
    limit: parseIntFlag(flags, 'limit'),
  })
  if (flagBool(flags, 'json')) {
    process.stdout.write(`${JSON.stringify(sessions, null, 2)}\n`)
    return
  }
  if (sessions.length === 0) {
    process.stdout.write('No sessions found.\n')
    return
  }
  const idWidth = Math.min(
    40,
    Math.max(2, ...sessions.map((s) => Math.min(40, s.id.length))),
  ) + 2
  const agentWidth = Math.max(5, ...sessions.map((s) => s.agent.length)) + 2
  process.stdout.write(
    `${pad('ID', idWidth)}${pad('AGENT', agentWidth)}${pad('UPDATED', 18)}${pad('MSGS', 6)}TITLE\n`,
  )
  for (const session of sessions) {
    const id = session.id.length > 40 ? session.id.slice(0, 39) + '…' : session.id
    const updated = session.updatedAt.replace('T', ' ').slice(0, 16)
    process.stdout.write(
      `${pad(id, idWidth)}${pad(session.agent, agentWidth)}${pad(updated, 18)}${pad(String(session.messageCount), 6)}${session.title ?? ''}\n`,
    )
  }
}

async function cmdShow(
  positionals: string[],
  flags: Record<string, string | boolean>,
): Promise<void> {
  const idOrPath = positionals[0]
  if (!idOrPath) throw new Error('show requires a session id or file path')
  const session = await readSession(idOrPath, {
    home: flagString(flags, 'home'),
  })
  if (flagBool(flags, 'json')) {
    process.stdout.write(`${JSON.stringify(session, null, 2)}\n`)
    return
  }
  const last = parseIntFlag(flags, 'last')
  const messages =
    last !== undefined ? session.messages.slice(-last) : session.messages
  const lines: string[] = []
  lines.push(`id:       ${session.id}`)
  lines.push(`agent:    ${session.agent}`)
  if (session.title) lines.push(`title:    ${session.title}`)
  if (session.cwd) lines.push(`cwd:      ${session.cwd}`)
  if (session.model) lines.push(`model:    ${session.model}`)
  lines.push(`started:  ${session.startedAt}`)
  lines.push(`updated:  ${session.updatedAt}`)
  lines.push(`messages: ${session.messageCount}`)
  if (session.tokens) lines.push(`tokens:   ${formatTokens(session.tokens)}`)
  if (session.cost !== undefined) lines.push(`cost:     ${formatCost(session.cost)}`)
  lines.push(`path:     ${session.path}`)
  lines.push('')
  if (last !== undefined && session.messages.length > messages.length) {
    lines.push(`(showing last ${messages.length} of ${session.messages.length} messages)`)
    lines.push('')
  }
  for (const message of messages) {
    const meta = [message.ts, message.model].filter(Boolean).join(' ')
    lines.push(`[${message.role}]${meta ? ` ${meta}` : ''}`)
    lines.push(message.text)
    lines.push('')
  }
  process.stdout.write(`${lines.join('\n')}\n`)
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function exportMarkdown(session: AgentSession): string {
  const lines: string[] = []
  lines.push(`# ${session.title ?? `Session ${session.id}`}`)
  lines.push('')
  lines.push(`- Agent: ${session.agent}`)
  lines.push(`- Session: ${session.id}`)
  if (session.cwd) lines.push(`- CWD: ${session.cwd}`)
  if (session.model) lines.push(`- Model: ${session.model}`)
  lines.push(`- Started: ${session.startedAt}`)
  lines.push(`- Updated: ${session.updatedAt}`)
  lines.push(`- Messages: ${session.messages.length}`)
  if (session.tokens) lines.push(`- Tokens: ${formatTokens(session.tokens)}`)
  if (session.cost !== undefined) lines.push(`- Recorded cost: ${formatCost(session.cost)}`)
  lines.push('')
  lines.push('---')
  for (const message of session.messages) {
    lines.push('')
    const meta = [message.ts, message.model].filter(Boolean).join(' ').trim()
    lines.push(`## ${message.role}${meta ? ` - ${meta}` : ''}`)
    lines.push('')
    lines.push(message.text)
  }
  return lines.join('\n') + '\n'
}

function exportHtml(session: AgentSession): string {
  const rows = session.messages
    .map((message) => {
      const meta = [message.ts, message.model].filter(Boolean).join(' ')
      return `<section class="msg ${message.role}">
  <header><span class="role">${escapeHtml(message.role)}</span>${meta ? ` <span class="meta">${escapeHtml(meta)}</span>` : ''}</header>
  <pre>${escapeHtml(message.text)}</pre>
</section>`
    })
    .join('\n')
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(session.title ?? `Session ${session.id}`)}</title>
<style>
  body { font-family: ui-sans-serif, system-ui, sans-serif; margin: 0 auto; max-width: 860px; padding: 24px; line-height: 1.5; color: #1f2328; background: #fff; }
  h1 { font-size: 1.5rem; margin: 0 0 8px; }
  .meta-block { font-size: 0.9rem; color: #57606a; margin-bottom: 24px; }
  .msg { border: 1px solid #d0d7de; border-radius: 8px; padding: 12px 16px; margin: 12px 0; }
  .msg.user { background: #f6f8fa; }
  .msg.assistant { background: #fff; }
  .msg.tool { background: #fbfbfc; border-style: dashed; }
  .msg.system { background: #fff8e5; }
  header { font-size: 0.8rem; text-transform: uppercase; letter-spacing: 0.04em; margin-bottom: 8px; }
  .role { font-weight: 600; }
  .meta { color: #57606a; margin-left: 8px; text-transform: none; letter-spacing: 0; }
  pre { white-space: pre-wrap; word-break: break-word; margin: 0; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.9rem; }
</style>
</head>
<body>
<h1>${escapeHtml(session.title ?? `Session ${session.id}`)}</h1>
<div class="meta-block">
  ${escapeHtml(session.agent)} &middot; ${escapeHtml(session.id)}<br>
  ${escapeHtml(session.startedAt)} &rarr; ${escapeHtml(session.updatedAt)}<br>
  ${session.cwd ? `${escapeHtml(session.cwd)}<br>` : ''}
  ${session.model ? `${escapeHtml(session.model)}<br>` : ''}
  ${session.messages.length} messages
</div>
${rows}
</body>
</html>
`
}

async function cmdExport(
  positionals: string[],
  flags: Record<string, string | boolean>,
): Promise<void> {
  const idOrPath = positionals[0]
  if (!idOrPath) throw new Error('export requires a session id or file path')
  const format = (flagString(flags, 'format') ?? 'md').toLowerCase()
  if (format !== 'md' && format !== 'json' && format !== 'html') {
    throw new Error(`--format must be md, json or html (got "${format}")`)
  }
  const session = await readSession(idOrPath, {
    home: flagString(flags, 'home'),
  })
  let content: string
  if (format === 'md') content = exportMarkdown(session)
  else if (format === 'html') content = exportHtml(session)
  else content = `${JSON.stringify(session, null, 2)}\n`
  const out = flagString(flags, 'out')
  if (out) {
    writeFileSync(out, content, 'utf8')
    process.stdout.write(
      `Wrote ${path.resolve(out)} (${Buffer.byteLength(content)} bytes)\n`,
    )
  } else {
    process.stdout.write(content)
  }
}

async function cmdSearch(
  positionals: string[],
  flags: Record<string, string | boolean>,
): Promise<void> {
  const query = positionals.join(' ')
  if (!query) throw new Error('search requires a query')
  const matches = await searchSessions(query, {
    home: flagString(flags, 'home'),
    agent: flagString(flags, 'agent'),
    since: validateSince(flagString(flags, 'since')),
    regex: flagBool(flags, 'regex'),
    limit: parseIntFlag(flags, 'limit', 20),
  })
  if (flagBool(flags, 'json')) {
    process.stdout.write(`${JSON.stringify(matches, null, 2)}\n`)
    return
  }
  if (matches.length === 0) {
    process.stdout.write('No matches.\n')
    return
  }
  for (const match of matches) {
    process.stdout.write(
      `${match.sessionId}#${match.messageIndex} [${match.agent}/${match.role}] ${match.snippet}\n`,
    )
  }
}

function statsBucketLine(name: string, bucket: StatsBucket): string {
  const cost = bucket.cost !== undefined ? ` cost=${formatCost(bucket.cost)}` : ''
  return `${pad(name, 16)} sessions=${bucket.sessions} messages=${bucket.messages} tokens(${formatTokens(bucket.tokens)})${cost}`
}

async function cmdStats(flags: Record<string, string | boolean>): Promise<void> {
  const stats = await sessionStats({
    home: flagString(flags, 'home'),
    since: validateSince(flagString(flags, 'since')),
  })
  if (flagBool(flags, 'json')) {
    process.stdout.write(`${JSON.stringify(stats, null, 2)}\n`)
    return
  }
  const lines: string[] = []
  lines.push(
    `Sessions: ${formatNumber(stats.sessions)}   Messages: ${formatNumber(stats.messages)}`,
  )
  lines.push(`Tokens: ${formatTokens(stats.tokens)}`)
  if (stats.cost !== undefined) lines.push(`Recorded cost: ${formatCost(stats.cost)}`)
  lines.push('')
  lines.push('By agent:')
  for (const agent of Object.keys(stats.byAgent).sort()) {
    const bucket = stats.byAgent[agent]
    if (bucket) lines.push(`  ${statsBucketLine(agent, bucket)}`)
  }
  if (Object.keys(stats.byDay).length > 0) {
    lines.push('')
    lines.push('By day:')
    for (const day of Object.keys(stats.byDay).sort()) {
      const bucket = stats.byDay[day]
      if (bucket) lines.push(`  ${statsBucketLine(day, bucket)}`)
    }
  }
  process.stdout.write(`${lines.join('\n')}\n`)
}

function cmdAgents(flags: Record<string, string | boolean>): void {
  const agents = listAgents({ home: flagString(flags, 'home') })
  if (flagBool(flags, 'json')) {
    process.stdout.write(`${JSON.stringify(agents, null, 2)}\n`)
    return
  }
  for (const agent of agents) {
    process.stdout.write(`${agent.name} (${agent.id})\n`)
    for (const dir of agent.dirs) process.stdout.write(`  ${dir}\n`)
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  if (flagBool(args.flags, 'help') || !args.command) {
    printHelp()
    return
  }
  if (flagBool(args.flags, 'version')) {
    process.stdout.write('0.1.2\n')
    return
  }
  switch (args.command) {
    case 'list':
      await cmdList(args.flags)
      break
    case 'show':
      await cmdShow(args.positionals, args.flags)
      break
    case 'export':
      await cmdExport(args.positionals, args.flags)
      break
    case 'search':
      await cmdSearch(args.positionals, args.flags)
      break
    case 'stats':
      await cmdStats(args.flags)
      break
    case 'agents':
      cmdAgents(args.flags)
      break
    default:
      throw new Error(`Unknown command "${args.command}" (try --help)`)
  }
}

main().catch((error) => {
  process.stderr.write(
    `agent-session-io: ${error instanceof Error ? error.message : String(error)}\n`,
  )
  process.exitCode = 1
})
