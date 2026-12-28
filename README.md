# agent-session-io

Part of the [Atheerium](https://atheerium.com) toolkit.

Read the session files of every coding agent from one small, typed, dependency-free
library and CLI.

Supports Claude Code, Codex, OpenCode, Gemini CLI and pi. Read-only: it never
modifies, moves or deletes session files.

## CLI quick start

```sh
npx agent-session-io list --since 30d
npx agent-session-io show <id|path> --last 20
npx agent-session-io search "cache key" --limit 20
npx agent-session-io export <id|path> --format md --out session.md
npx agent-session-io stats --since 30d
npx agent-session-io stats --since 30d --json
# every command accepts --home <dir> to read a different home directory
```

`export --format` accepts `md`, `json` or `html`. `list`, `show`, `search`,
`stats` and `agents` all support `--json`.

## Embed this in your tool

```ts
import {
  listSessions,
  readSession,
  searchSessions,
  sessionStats,
} from 'agent-session-io'

const sessions = await listSessions({ since: '30d', limit: 20 })
const session = await readSession(sessions[0].id) // or a file path
console.log(session.title, session.messages.length)

const hits = await searchSessions('cache', { regex: false, limit: 10 })
const stats = await sessionStats({ since: '30d' })
console.log(stats.sessions, stats.tokens, stats.byAgent)
```

Per-adapter imports are available too:

```ts
import claudeCode from 'agent-session-io/claude-code'
const metas = await claudeCode.list(process.env.HOME!)
```

Types: `SessionMeta`, `Message`, `AgentSession`, `SearchMatch`, `SessionStats`,
`Adapter`. All functions are async. `readSession` accepts a session id, a unique
id prefix, or a file path. Unparseable files are skipped with a warning on
`stderr`; a broken file never breaks a listing.

## Agents

| Agent | id | Location read | Status |
| --- | --- | --- | --- |
| Claude Code | `claude-code` | `~/.claude/projects/**/*.jsonl` | tested on real dir + fixture |
| Codex | `codex` | `~/.codex/sessions/**/*.jsonl` | tested on real dir + fixture |
| OpenCode | `opencode` | `~/.local/share/opencode/opencode.db` (SQLite, Node >= 22.5) and legacy `storage/` JSON | SQLite tested on real dir (v2.6.7), legacy JSON tested on fixture |
| Gemini CLI | `gemini-cli` | `~/.gemini/tmp/*/chats/*.jsonl` (and legacy `*.json`) | fixture only, untested on a real install |
| pi | `pi` | `~/.pi/agent/sessions/*/*.jsonl` | tested on real dir + fixture |

Details and sample records for every format are in [docs/FORMATS.md](docs/FORMATS.md).
Cost is reported only when the session file itself records a cost (currently
Claude Code and pi). No pricing tables or network calls are used.

## Add an adapter

1. Create `src/adapters/<id>.ts` exporting an `Adapter` from `../types.js`:
   `{ id, name, dirs(home), list(home), read(path) }`.
2. `dirs(home)` returns the directories to scan for that agent.
3. `list(home)` returns `SessionMeta[]` without keeping full message bodies in
   memory (stream files, skip unparseable ones with `warn()` from `../util.js`).
4. `read(path)` returns a normalised `AgentSession` with `messages` using only
   roles `user`, `assistant`, `system`, `tool`.
5. Register it in `src/adapters/index.ts` and add its entry + `exports` subpath
   in `tsup.config.ts` and `package.json`.
6. Add a synthetic fixture under `test/fixtures/home` and a test in
   `test/adapters.test.mjs`.

Never copy real session files into fixtures: they contain private code.

## Development

Requires Node >= 20. ESM, TypeScript, `tsup` build, no runtime dependencies.

```sh
npm install
npm run typecheck
npm test          # builds, then runs node --test against dist/
npm run build
```

## License

MIT
