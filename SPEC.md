# agent-session-io — spec

**Mission.** One small library + CLI that reads the session files of every coding
agent (Claude Code, Codex, OpenCode, Gemini CLI, pi, dsh) — list, show, search, export,
stats — and that other tools can depend on.

- npm name: `agent-session-io` (free on npm, checked 2026-12-27)
- Idea rank: **2 of 10** in the npm lane (index: `~/dev/personal/NPM-LANE.md`)
- Repo: local-only, single package, Node >= 20, TypeScript, ESM

## Why this exists

`cc-session-io` — a library that only handles Claude Code session files — does
**412,603 downloads/month** (npm downloads API, 2026-12-27), up from 2k/month in June,
with **3 GitHub stars** and about 30 repositories embedding it (GitHub code search,
2026-12-27: bridges, viewers, wrappers). Downloads in this ecosystem come from being a
dependency, not from stars.

Every transcript/cost/review/bridge tool re-implements the same parsing. There is a
known list of small Claude-only converters (claude-code-transcripts, cc-transcript,
claudist, session-slides, cc-prism, curt-convert…). No cross-harness session library
exists. The harnesses themselves are growing (opencode CLI ≈ 15M downloads/month).

## What exists on this machine (inspect read-only to learn the formats)

`~/.claude/` · `~/.codex/` · `~/.config/opencode/` + `~/.local/share/opencode/` ·
`~/.gemini/` · `~/.pi/`. Installed binaries: `codex`, `opencode`, `jcode`.

## v0.1 — build exactly this

### Library API (default export + subpath per adapter)

    import { listAgents, listSessions, readSession, searchSessions, sessionStats } from 'agent-session-io'
    import claudeCode from 'agent-session-io/claude-code'   // per-adapter, optional

    interface SessionMeta {
      id: string; agent: 'claude-code' | 'codex' | 'opencode' | 'gemini-cli' | 'pi' | string
      path: string; cwd?: string; title?: string
      startedAt: string; updatedAt: string
      model?: string
      messageCount: number
      tokens?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }
    }
    interface Message { role: 'user' | 'assistant' | 'system' | 'tool'; text: string; ts?: string; model?: string }
    interface AgentSession extends SessionMeta { messages: Message[] }

- `listSessions({home?, agent?, since?, limit?})` — merged, newest first, lazy (never
  reads full bodies to list).
- `readSession(idOrPath, {home?})` — full, normalised.
- `searchSessions(query, {home?, regex?, limit?})` — substring or regex over message
  text; returns matches with session id and message index.
- `sessionStats({home?, since?})` — counts, tokens, per agent, per day; estimated cost
  only when the session itself records a cost.
- Adapter contract: `{ id, dirs(home), list(home), read(path) }` in `src/adapters/`.
  Unparseable files are skipped with a warning on stderr — never crash a listing.

### CLI

    npx agent-session-io list [--agent <id>] [--since 30d] [--json]
    npx agent-session-io show <id|path> [--last N] [--json]
    npx agent-session-io export <id|path> --format md|json|html [--out file]
    npx agent-session-io search "<text>" [--limit 20]
    npx agent-session-io stats [--since 30d] [--json]
    # global: --home <dir> (override $HOME)

### Research first (30–45 min, read-only)

For each harness, find the real session location and shape: look at the files under
the dirs above and at the tool's own docs/source. Write what you learned in
`docs/FORMATS.md` (paths, one sample record with sensitive values replaced by
placeholders). If a harness is not installed, implement it only from public docs and
mark it `untested` in `docs/FORMATS.md`.

## Out of scope for v0.1

No TUI, no web UI, no database, no cloud, no cost API calls, no convert-to-another-agent
(the md export is the handoff format for now). No writing to any agent's session dir.

## Rules (non-negotiable)

- **Read-only on user data.** Never modify, move or delete files in `~/.claude`,
  `~/.codex`, `~/.local/share/opencode`, `~/.gemini`, `~/.pi`.
- **Never copy real sessions into the repo** — they contain private code. Fixtures in
  `test/fixtures/` are synthetic, written in the observed shape.
- Local only: no push, no npm publish, no GitHub repo, no posts.
- Dependencies: none at runtime except optionally one arg parser. Node `fs` only.
  TypeScript, `tsup` build (ESM + `.d.ts`), `exports` map with `./claude-code` etc.
- Tests: `node --test`, fixture-based per adapter; a fixture file that fails to parse
  must not break `listSessions`.
- Gate before every commit: `npm run typecheck && npm test && npm run build`.
- Do not touch anything outside this directory. Git: local `main`, Conventional Commits.

## Definition of done (v0.1)

- At least Claude Code and one other adapter work against fixtures; `list/show/search/
  stats` work end to end on this machine against the real dirs (read-only).
- README: 10-line quick start for CLI, 10-line "embed this in your tool" for library
  authors, the adapter table, how to add an adapter.
- Package publishes as `agent-session-io` with `files: ["dist"]`, MIT licence.

## How this wins

It is a dependency play: every viewer, cost tracker, bridge and "wrap my year of
coding" toy that embeds it adds downloads. Make embedding knock-out simple (one import,
typed, small, no deps) and open issues for adapter requests. Also a one-liner demo:
`npx agent-session-io stats --since 30d`.

## Status (update after each working session)

- v0.1: done, 2026-12-27
  - Library API: `listAgents`, `listSessions`, `readSession`, `searchSessions`,
    `sessionStats`, default export plus per-adapter subpaths (`/claude-code`,
    `/codex`, `/opencode`, `/gemini-cli`, `/pi`).
  - Adapters: claude-code, codex, pi and opencode tested against synthetic
    fixtures; opencode also reads the real SQLite store (`opencode.db`, v2.6.7)
    read-only via `node:sqlite` on Node >= 22.5 and the legacy JSON `storage/`
    layout. gemini-cli is implemented from public docs + fixture only, untested
    against a real install (local `~/.gemini` only holds Antigravity CLI data).
  - CLI: `list`, `show`, `export --format md|json|html`, `search`, `stats`, plus
    `agents`; `--home` supported globally; `--json` on all data commands.
  - Tests: 10 `node --test` cases using only synthetic fixtures under
    `test/fixtures/` (all adapters, malformed file skipped with stderr warning,
    filters, search, stats, CLI end to end). Gate green:
    `npm run typecheck && npm test && npm run build`.
  - Verified read-only against real dirs on this machine: list/show/search/
    stats/export work end to end (last 30d: 131 sessions = 121 opencode SQLite,
    9 codex, 1 pi; claude-code real sessions listed separately via `--agent`).
  - Docs: `docs/FORMATS.md` (paths + redacted samples per harness), `README.md`
    (CLI quick start, embedding, adapter table, how to add an adapter).
  - Open / next: test gemini-cli against a real Gemini CLI install; OpenCode
    SQLite needs Node >= 22.5 (Node 20 skips it with a warning, legacy JSON
    still works); nothing pushed or published per rules.
