import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import api, {
  listAgents,
  listSessions,
  parseSince,
  readSession,
  searchSessions,
  sessionStats,
} from '../dist/index.js'
import claudeCode from '../dist/claude-code.js'
import codex from '../dist/codex.js'
import geminiCli from '../dist/gemini-cli.js'
import opencode from '../dist/opencode.js'
import pi from '../dist/pi.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const home = path.join(root, 'test', 'fixtures', 'home')
const cliPath = path.join(root, 'dist', 'cli.js')

const CLAUDE_ID = '11111111-1111-4111-8111-111111111111'
const CODEX_ID = '22222222-2222-4222-8222-222222222222'
const PI_ID = '33333333-3333-4333-8333-333333333333'
const GEMINI_ID = '44444444-4444-4444-8444-444444444444'
const OPENCODE_ID = 'ses_legacy1'

function runCli(args) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    encoding: 'utf8',
  })
}

test('listAgents exposes all adapters and their directories', () => {
  const agents = listAgents({ home })
  assert.deepEqual(
    agents.map((a) => a.id),
    ['claude-code', 'codex', 'opencode', 'gemini-cli', 'pi'],
  )
  for (const agent of agents) {
    assert.ok(agent.name)
    assert.ok(Array.isArray(agent.dirs))
    assert.ok(agent.dirs.length > 0)
    assert.ok(agent.dirs.every((dir) => dir.startsWith(home)))
  }
  assert.equal(typeof api.listSessions, 'function')
  assert.equal(typeof api.readSession, 'function')
  assert.equal(typeof api.searchSessions, 'function')
  assert.equal(typeof api.sessionStats, 'function')
})

test('listSessions merges adapters newest first and skips broken files', async () => {
  const sessions = await listSessions({ home })
  assert.equal(sessions.length, 5)
  assert.deepEqual(
    sessions.map((s) => s.agent),
    ['gemini-cli', 'opencode', 'pi', 'codex', 'claude-code'],
  )
  assert.deepEqual(
    sessions.map((s) => s.id),
    [GEMINI_ID, OPENCODE_ID, PI_ID, CODEX_ID, CLAUDE_ID],
  )
  for (let i = 1; i < sessions.length; i++) {
    assert.ok(
      Date.parse(sessions[i - 1].updatedAt) >= Date.parse(sessions[i].updatedAt),
    )
  }
  assert.ok(sessions.every((s) => s.path && s.startedAt && s.updatedAt))
})

test('listSessions returns expected metadata for each adapter', async () => {
  const sessions = await listSessions({ home })
  const byId = new Map(sessions.map((s) => [s.id, s]))

  const claude = byId.get(CLAUDE_ID)
  assert.equal(claude.agent, 'claude-code')
  assert.equal(claude.title, 'Add hello endpoint')
  assert.equal(claude.cwd, '/home/sample/demo')
  assert.equal(claude.model, 'claude-sonnet-4-5')
  assert.equal(claude.messageCount, 5)
  assert.deepEqual(claude.tokens, {
    input: 300,
    output: 50,
    cacheRead: 130,
    cacheWrite: 10,
  })
  assert.equal(claude.cost, 0.0123)
  assert.equal(claude.startedAt, '2026-12-01T10:00:00.000Z')
  assert.equal(claude.updatedAt, '2026-12-01T10:00:10.000Z')

  const codexMeta = byId.get(CODEX_ID)
  assert.equal(codexMeta.agent, 'codex')
  assert.equal(codexMeta.title, 'Fix the failing test')
  assert.equal(codexMeta.cwd, '/home/sample/codex')
  assert.equal(codexMeta.model, 'gpt-5-codex')
  assert.equal(codexMeta.messageCount, 5)
  assert.deepEqual(codexMeta.tokens, {
    input: 1200,
    output: 80,
    cacheRead: 200,
    cacheWrite: 0,
  })
  assert.equal(codexMeta.cost, undefined)

  const piMeta = byId.get(PI_ID)
  assert.equal(piMeta.agent, 'pi')
  assert.equal(piMeta.title, 'Explain the cache bug')
  assert.equal(piMeta.model, 'claude-sonnet-4-5')
  assert.equal(piMeta.messageCount, 4)
  assert.deepEqual(piMeta.tokens, {
    input: 300,
    output: 40,
    cacheRead: 10,
    cacheWrite: 5,
  })
  assert.equal(piMeta.cost, 0.003)

  const opencodeMeta = byId.get(OPENCODE_ID)
  assert.equal(opencodeMeta.agent, 'opencode')
  assert.equal(opencodeMeta.title, 'Legacy opencode session')
  assert.equal(opencodeMeta.cwd, '/home/sample/opencode')
  assert.equal(opencodeMeta.model, 'claude-sonnet-4-5')
  assert.equal(opencodeMeta.messageCount, 2)
  assert.deepEqual(opencodeMeta.tokens, {
    input: 400,
    output: 50,
    cacheRead: 20,
    cacheWrite: 10,
  })
  assert.equal(opencodeMeta.cost, 0.004)

  const geminiMeta = byId.get(GEMINI_ID)
  assert.equal(geminiMeta.agent, 'gemini-cli')
  assert.equal(geminiMeta.title, 'Summarize README')
  assert.equal(geminiMeta.cwd, '/home/sample/gemini')
  assert.equal(geminiMeta.model, 'gemini-2.5-pro')
  assert.equal(geminiMeta.messageCount, 2)
  assert.deepEqual(geminiMeta.tokens, {
    input: 700,
    output: 60,
    cacheRead: 30,
    cacheWrite: 0,
  })
  assert.equal(geminiMeta.cost, undefined)
})

test('listSessions supports agent, since and limit filters', async () => {
  const onlyClaude = await listSessions({ home, agent: 'claude-code' })
  assert.equal(onlyClaude.length, 1)
  assert.equal(onlyClaude[0].id, CLAUDE_ID)

  const since = await listSessions({ home, since: '2026-12-04' })
  assert.deepEqual(since.map((s) => s.id), [GEMINI_ID, OPENCODE_ID])

  const limited = await listSessions({ home, limit: 2 })
  assert.equal(limited.length, 2)
  assert.equal(limited[0].id, GEMINI_ID)

  const recent = await listSessions({ home, since: '30d' })
  assert.equal(recent.length, 5)

  await assert.rejects(() => listSessions({ home, agent: 'nope' }))
})

test('readSession normalises messages per adapter and matches list counts', async () => {
  const sessions = await listSessions({ home })
  for (const meta of sessions) {
    const session = await readSession(meta.id, { home })
    assert.equal(session.id, meta.id)
    assert.equal(session.agent, meta.agent)
    assert.equal(
      session.messages.length,
      meta.messageCount,
      `messageCount mismatch for ${meta.agent}`,
    )
    for (const message of session.messages) {
      assert.ok(['user', 'assistant', 'system', 'tool'].includes(message.role))
      assert.equal(typeof message.text, 'string')
      assert.ok(message.text.length > 0)
    }
  }

  const claude = await readSession(CLAUDE_ID, { home })
  assert.equal(claude.messages[0].role, 'user')
  assert.equal(claude.messages[0].text, 'Please add a hello endpoint')
  assert.equal(claude.messages[1].role, 'assistant')
  assert.equal(claude.messages[1].text, 'I will add the endpoint.')
  assert.equal(claude.messages[1].model, 'claude-sonnet-4-5')
  assert.equal(claude.messages[2].role, 'tool')
  assert.match(claude.messages[2].text, /Read/)
  assert.equal(claude.messages[3].role, 'tool')
  assert.equal(claude.messages[3].text, 'export const app = express()')
  assert.equal(claude.messages[4].role, 'assistant')
  assert.match(claude.messages[4].text, /hello endpoint/)

  const codexSession = await readSession(CODEX_ID, { home })
  assert.deepEqual(
    codexSession.messages.map((m) => m.role),
    ['system', 'user', 'tool', 'tool', 'assistant'],
  )
  assert.equal(codexSession.messages[1].text, 'Fix the failing test')
  assert.equal(codexSession.messages[2].text, '[tool:shell] {"command":"npm test"}')
  assert.equal(codexSession.messages[3].text, '1 test passed')
  assert.equal(codexSession.messages[4].text, 'I fixed the assertion.')

  const piSession = await readSession(PI_ID, { home })
  assert.deepEqual(
    piSession.messages.map((m) => m.role),
    ['user', 'assistant', 'tool', 'tool'],
  )
  assert.equal(piSession.messages[1].text, 'The cache key is missing a tenant id.')
  assert.ok(!piSession.messages.some((m) => m.text.includes('hidden reasoning')))
  assert.match(piSession.messages[2].text, /\[tool:read\]/)
  assert.equal(piSession.messages[3].text, 'export function key(x) { return x }')

  const opencodeSession = await readSession(OPENCODE_ID, { home })
  assert.equal(opencodeSession.messages[0].text, 'Look at package.json')
  assert.match(opencodeSession.messages[1].text, /agent-session-io/)
  assert.match(opencodeSession.messages[1].text, /\[tool:read\]/)

  const geminiSession = await readSession(GEMINI_ID, { home })
  assert.equal(geminiSession.messages[0].role, 'user')
  assert.equal(geminiSession.messages[0].text, 'Summarize README')
  assert.equal(geminiSession.messages[1].role, 'assistant')
  assert.match(geminiSession.messages[1].text, /session reader library/)
  assert.match(geminiSession.messages[1].text, /\[tool:read_file\]/)
})

test('readSession resolves ids, prefixes and file paths; subpaths export adapters', async () => {
  const byPath = await readSession(
    path.join(
      home,
      '.claude',
      'projects',
      '-home-sample-demo',
      `${CLAUDE_ID}.jsonl`,
    ),
  )
  assert.equal(byPath.id, CLAUDE_ID)

  const byPrefix = await readSession('ses_legacy', { home })
  assert.equal(byPrefix.id, OPENCODE_ID)

  await assert.rejects(() => readSession('does-not-exist', { home }))

  const subpaths = { claudeCode, codex, opencode, geminiCli, pi }
  assert.equal(subpaths.claudeCode.id, 'claude-code')
  assert.equal(subpaths.codex.id, 'codex')
  assert.equal(subpaths.opencode.id, 'opencode')
  assert.equal(subpaths.geminiCli.id, 'gemini-cli')
  assert.equal(subpaths.pi.id, 'pi')
  const claude = await subpaths.claudeCode.read(
    path.join(
      home,
      '.claude',
      'projects',
      '-home-sample-demo',
      `${CLAUDE_ID}.jsonl`,
    ),
  )
  assert.equal(claude.messages.length, 5)
})

test('searchSessions does substring and regex search with message indices', async () => {
  const hits = await searchSessions('hello endpoint', { home })
  assert.ok(hits.length >= 2)
  assert.ok(hits.every((h) => h.sessionId === CLAUDE_ID))
  assert.ok(hits.some((h) => h.messageIndex === 0 && h.role === 'user'))
  assert.ok(hits.some((h) => h.messageIndex === 4 && h.role === 'assistant'))
  assert.ok(hits.every((h) => typeof h.snippet === 'string' && h.snippet.length > 0))

  const regexHits = await searchSessions('cache\\s+(bug|key)', {
    home,
    regex: true,
  })
  assert.ok(regexHits.length >= 1)
  assert.ok(regexHits.every((h) => h.sessionId === PI_ID))

  const limited = await searchSessions('endpoint', { home, limit: 1 })
  assert.equal(limited.length, 1)

  const none = await searchSessions('no-such-term-xyz', { home })
  assert.deepEqual(none, [])

  await assert.rejects(() => searchSessions('[invalid', { home, regex: true }))
})

test('sessionStats aggregates sessions, messages, tokens, cost and days', async () => {
  const stats = await sessionStats({ home })
  assert.equal(stats.sessions, 5)
  assert.equal(stats.messages, 18)
  assert.deepEqual(stats.tokens, {
    input: 2900,
    output: 280,
    cacheRead: 390,
    cacheWrite: 25,
  })
  assert.ok(Math.abs(stats.cost - 0.0193) < 1e-9)
  assert.equal(stats.byAgent['claude-code'].sessions, 1)
  assert.equal(stats.byAgent.codex.sessions, 1)
  assert.equal(stats.byAgent['gemini-cli'].sessions, 1)
  assert.equal(stats.byAgent.opencode.sessions, 1)
  assert.equal(stats.byAgent.pi.sessions, 1)
  assert.equal(stats.byAgent.codex.cost, undefined)
  assert.deepEqual(Object.keys(stats.byDay).sort(), [
    '2026-12-01',
    '2026-12-02',
    '2026-12-03',
    '2026-12-04',
    '2026-12-05',
  ])
  assert.equal(stats.byDay['2026-12-01'].sessions, 1)

  const since = await sessionStats({ home, since: '2026-12-04' })
  assert.equal(since.sessions, 2)
})

test('parseSince understands durations and dates', () => {
  const now = Date.now()
  const d30 = parseSince('30d')
  assert.ok(d30 !== undefined && Math.abs(now - 30 * 86400000 - d30) < 5000)
  assert.equal(parseSince('2026-12-01T00:00:00Z'), Date.UTC(2026, 11, 1))
  assert.equal(parseSince('not-a-date'), undefined)
})

test('CLI list/show/search/stats/export work end to end', () => {
  const list = runCli(['list', '--home', home, '--json'])
  assert.equal(list.status, 0, list.stderr)
  const listJson = JSON.parse(list.stdout)
  assert.equal(listJson.length, 5)
  assert.match(list.stderr, /broken\.jsonl/)
  assert.match(list.stderr, /warning/)

  const filtered = runCli([
    'list',
    '--home',
    home,
    '--agent',
    'pi',
    '--since',
    '2026-12-01',
    '--json',
  ])
  assert.equal(filtered.status, 0, filtered.stderr)
  assert.deepEqual(
    JSON.parse(filtered.stdout).map((s) => s.id),
    [PI_ID],
  )

  const show = runCli(['show', CLAUDE_ID, '--home', home, '--json'])
  assert.equal(show.status, 0, show.stderr)
  const showJson = JSON.parse(show.stdout)
  assert.equal(showJson.messages.length, 5)

  const showLast = runCli(['show', CLAUDE_ID, '--home', home, '--last', '1'])
  assert.equal(showLast.status, 0, showLast.stderr)
  assert.match(showLast.stdout, /Added the hello endpoint/)
  assert.doesNotMatch(showLast.stdout, /Please add a hello endpoint/)

  const search = runCli(['search', 'hello', '--home', home, '--json'])
  assert.equal(search.status, 0, search.stderr)
  const matches = JSON.parse(search.stdout)
  assert.ok(matches.length >= 2)
  assert.equal(matches[0].sessionId, CLAUDE_ID)

  const stats = runCli(['stats', '--home', home, '--json'])
  assert.equal(stats.status, 0, stats.stderr)
  const statsJson = JSON.parse(stats.stdout)
  assert.equal(statsJson.sessions, 5)
  assert.ok(Math.abs(statsJson.cost - 0.0193) < 1e-9)

  const statsHuman = runCli(['stats', '--home', home])
  assert.equal(statsHuman.status, 0, statsHuman.stderr)
  assert.match(statsHuman.stdout, /By agent:/)

  const md = runCli(['export', CLAUDE_ID, '--home', home, '--format', 'md'])
  assert.equal(md.status, 0, md.stderr)
  assert.match(md.stdout, /# Add hello endpoint/)
  assert.match(md.stdout, /## user/)
  assert.match(md.stdout, /Added the hello endpoint/)

  const html = runCli(['export', CLAUDE_ID, '--home', home, '--format', 'html'])
  assert.equal(html.status, 0, html.stderr)
  assert.match(html.stdout, /<!doctype html>/)
  assert.match(html.stdout, /Added the hello endpoint/)

  const json = runCli(['export', PI_ID, '--home', home, '--format', 'json'])
  assert.equal(json.status, 0, json.stderr)
  assert.equal(JSON.parse(json.stdout).id, PI_ID)

  const tmp = fs.mkdtempSync(path.join(root, 'test', '.tmp-'))
  try {
    const outFile = path.join(tmp, 'session.md')
    const out = runCli([
      'export',
      CLAUDE_ID,
      '--home',
      home,
      '--format',
      'md',
      '--out',
      outFile,
    ])
    assert.equal(out.status, 0, out.stderr)
    assert.ok(fs.existsSync(outFile))
    assert.match(fs.readFileSync(outFile, 'utf8'), /Add hello endpoint/)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }

  const missing = runCli(['show', 'nope', '--home', home])
  assert.notEqual(missing.status, 0)
  assert.match(missing.stderr, /Session not found/)

  const badSince = runCli(['list', '--home', home, '--since', 'garbage'])
  assert.notEqual(badSince.status, 0)
  assert.match(badSince.stderr, /Invalid --since/)

  const help = runCli(['--help'])
  assert.equal(help.status, 0)
  assert.match(help.stdout, /agent-session-io list/)
})
