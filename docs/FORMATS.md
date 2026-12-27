# Session formats observed on 2026-12-27

All paths are under `$HOME` (override with `--home` / `{ home }`). Everything is
read-only. Samples below are redacted synthetic versions of the observed shapes.

## Claude Code

Status: tested against the real `~/.claude/projects` directory and a synthetic fixture.

- Path: `~/.claude/projects/<project-slug>/<sessionId>.jsonl`
- Encoding: JSON Lines, one JSON object per line.
- Useful records:
  - `type: "summary"` with `summary` (title).
  - `type: "user"` with `timestamp`, `cwd`, `sessionId`, `message.role`, `message.content` (string or blocks: `text`, `tool_result`).
  - `type: "assistant"` with `message.model`, `message.id`, `message.usage`, `message.content` (blocks: `text`, `tool_use`, `thinking`).
  - `type: "cost-state"` with `totalCostUSD` (recorded session cost).
  - Other records (`mode`, `permission-mode`, `attachment`, `system`, `file-history-snapshot`, `last-prompt`) are metadata and are skipped.

Sample (redacted):

```json
{"type":"summary","summary":"Add hello endpoint","sessionId":"<uuid>"}
{"type":"user","timestamp":"2026-12-01T10:00:00.000Z","cwd":"<cwd>","sessionId":"<uuid>","message":{"role":"user","content":"Please add a hello endpoint"}}
{"type":"assistant","timestamp":"2026-12-01T10:00:05.000Z","cwd":"<cwd>","sessionId":"<uuid>","message":{"id":"msg_1","model":"claude-sonnet-4-5","role":"assistant","usage":{"input_tokens":100,"output_tokens":20,"cache_read_input_tokens":50,"cache_creation_input_tokens":10},"content":[{"type":"text","text":"I will add the endpoint."},{"type":"tool_use","id":"t1","name":"Read","input":{"file_path":"src/server.ts"}}]}}
{"type":"user","timestamp":"2026-12-01T10:00:06.000Z","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":[{"type":"text","text":"export const app = express()"}]}]}}
{"type":"cost-state","sessionId":"<uuid>","totalCostUSD":0.0123}
```

Mapping: `text` blocks become user/assistant messages, `tool_use` and
`tool_result` become `tool` messages, `thinking` is skipped. Usage is summed per
unique `message.id`. `<synthetic>` models are ignored.

## Codex

Status: tested against the real `~/.codex/sessions` directory and a synthetic fixture.

- Path: `~/.codex/sessions/YYYY/MM/DD/rollout-<timestamp>-<uuid>.jsonl`
- Encoding: JSON Lines. Each line is `{timestamp, ordinal, type, payload}`.
- Useful records:
  - `session_meta`: `payload.id` / `payload.session_id`, `payload.cwd`, `payload.timestamp`.
  - `turn_context`: `payload.model`.
  - `response_item` with `payload.type == "message"`: `payload.role` (`user`, `assistant`, `developer` -> system), `payload.content` blocks (`input_text`, `output_text`, `text`).
  - `response_item` with `payload.type == "function_call"` / `"function_call_output"`: tool calls and outputs.
  - `token_usage_record`: `payload.model`, `payload.usage` (this turn) and `payload.thread_token_usage` (cumulative; used as the session total).
- No cost is recorded in these files, so the adapter reports no cost.

Sample (redacted):

```json
{"timestamp":"2026-12-02T09:00:00.000Z","ordinal":1,"type":"session_meta","payload":{"id":"<uuid>","session_id":"<uuid>","timestamp":"2026-12-02T09:00:00.000Z","cwd":"<cwd>"}}
{"timestamp":"2026-12-02T09:00:01.000Z","ordinal":2,"type":"turn_context","payload":{"model":"gpt-5-codex"}}
{"timestamp":"2026-12-02T09:00:02.000Z","ordinal":3,"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Fix the failing test"}]}}
{"timestamp":"2026-12-02T09:00:06.000Z","ordinal":4,"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"I fixed the assertion."}]}}
{"timestamp":"2026-12-02T09:00:06.000Z","ordinal":5,"type":"token_usage_record","payload":{"model":"gpt-5-codex","usage":{"input_tokens":500,"cached_input_tokens":100,"output_tokens":30},"thread_token_usage":{"input_tokens":1200,"cached_input_tokens":200,"cache_write_input_tokens":0,"output_tokens":80}}}
```

## OpenCode

Status: SQLite layout tested against the real OpenCode v2.6.7 store (Node 26);
legacy JSON layout tested against a synthetic fixture.

OpenCode has two storage layouts. The adapter reads whichever exists.

### SQLite (v2.x)

- Path: `~/.local/share/opencode/opencode.db`
- Read-only via Node's built-in `node:sqlite` (Node >= 22.5). On Node 20 the
  adapter skips this store with a warning; the legacy JSON layout still works.
- Tables used:
  - `session_v2` (current) and `session` (older rows not in `session_v2`):
    `id`, `directory`, `title`, `model`, `cost`, `tokens_input`, `tokens_output`,
    `tokens_cache_read`, `tokens_cache_write`, `time_created`, `time_updated`.
  - `session_message` (`type` `user` / `assistant`, `seq`, `data`) plus
    `session_part` (`type` `text` / `tool` / `reasoning`, `data`).
  - `message` and `part` for the older `session` rows.

Sample shapes (redacted):

```json
// session_v2 row
{"id":"ses_<id>","directory":"<cwd>","title":"New session - 2026-09-25...","model":"{\"id\":\"<model>\",\"providerID\":\"<provider>\"}","cost":0,"tokens_input":0,"tokens_output":0,"tokens_cache_read":0,"tokens_cache_write":0,"time_created":1790358154601,"time_updated":1790358154719}
// session_message data (user / assistant)
{"text":"<user text>","time":{"created":1790358154674}}
{"agent":"...","model":{"providerID":"<provider>","id":"<model>"},"content":[],"cost":0,"tokens":{"input":0,"output":0,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":...,"completed":...}}
// session_part data
{"type":"text","text":"<assistant text>"}
{"type":"tool","id":"<id>","name":"bash","state":{"status":"completed","input":{},"content":[]}}
```

### Legacy JSON storage (older OpenCode versions)

- Root: `~/.local/share/opencode/storage` (also checked: `~/.config/opencode/storage`)
- `session/<projectId>/<sessionId>.json`:
  `{id, projectID, directory, title, time:{created,updated}}`
- `message/<sessionId>/<messageId>.json`:
  `{id, sessionID, role, time:{created,completed}, modelID, providerID, tokens:{input,output,reasoning,cache:{read,write}}, cost}`
- `part/<messageId>/<partId>.json`:
  `{type:"text", text}`, `{type:"tool", tool, state:{input,output}}`, `reasoning`, `step-finish`.

The adapter combines each message's text and tool parts into one normalised
message; reasoning parts are skipped.

## Gemini CLI

Status: UNTESTED against a real installation. The local `~/.gemini` directory
only contains Antigravity CLI data (`antigravity-cli/`, `conversation_summaries.db`),
which is a different harness and is not read by this adapter. The shape below is
taken from the public `google-gemini/gemini-cli` source
(`chatRecordingService.ts`) and is covered by a synthetic fixture.

- Path: `~/.gemini/tmp/<projectHash>/chats/session-<timestamp>-<shortId>.jsonl`
  (legacy versions: `session-*.json` with `{sessionId, projectHash, startTime, lastUpdated, messages}`)
- JSON Lines records:
  - Metadata: `{sessionId, projectHash, startTime, lastUpdated, kind, directories, summary?}`
  - Message: `{id, timestamp, type:"user"|"gemini", content, model?, tokens?:{input,output,cached,thoughts,tool,total}, toolCalls?:[{id,name,args,result,status}]}`
  - Control records: `{$rewindTo}`, `{$patch}`, `{$set}`.

Sample (redacted):

```json
{"sessionId":"<uuid>","projectHash":"<hash>","startTime":"2026-12-05T08:00:00.000Z","lastUpdated":"2026-12-05T08:01:00.000Z","directories":["<cwd>"]}
{"id":"gm1","timestamp":"2026-12-05T08:00:05.000Z","type":"user","content":"Summarize README"}
{"id":"gm2","timestamp":"2026-12-05T08:00:10.000Z","type":"gemini","content":"It is a session reader library.","tokens":{"input":700,"output":60,"cached":30,"total":795},"model":"gemini-2.5-pro","toolCalls":[{"id":"t1","name":"read_file","args":{"path":"README.md"},"result":"# agent-session-io","status":"success"}]}
```

No cost is recorded, so none is reported. `gemini` maps to `assistant`.

## pi

Status: tested against the real `~/.pi/agent/sessions` directory and a synthetic fixture.

- Path: `~/.pi/agent/sessions/<project-slug>/<timestamp>_<uuid>.jsonl`
- Encoding: JSON Lines.
- Records:
  - `{type:"session", version, id, timestamp, cwd}`
  - `{type:"model_change", provider, modelId}`
  - `{type:"message", message:{role:"user"|"assistant"|"toolResult", content:[...], model?, usage?, timestamp}}`
    - content blocks: `text`, `thinking` (skipped), `toolCall` (mapped to `tool`).
    - `toolResult` maps to `tool`.
    - `usage`: `{input, output, cacheRead, cacheWrite, reasoning, totalTokens, cost:{total}}`.
      `cost.total` is summed into the recorded session cost.

Sample (redacted):

```json
{"type":"session","version":3,"id":"<uuid>","timestamp":"2026-12-03T12:00:00.000Z","cwd":"<cwd>"}
{"type":"model_change","id":"mc1","parentId":null,"timestamp":"2026-12-03T12:00:00.500Z","provider":"anthropic","modelId":"claude-sonnet-4-5"}
{"type":"message","id":"m1","timestamp":"2026-12-03T12:00:01.000Z","message":{"role":"user","content":[{"type":"text","text":"Explain the cache bug"}],"timestamp":"2026-12-03T12:00:01.000Z"}}
{"type":"message","id":"m2","timestamp":"2026-12-03T12:00:03.000Z","message":{"role":"assistant","model":"claude-sonnet-4-5","content":[{"type":"text","text":"The cache key is missing a tenant id."},{"type":"toolCall","id":"tc1","name":"read","arguments":{"path":"cache.ts"}}],"usage":{"input":300,"output":40,"cacheRead":10,"cacheWrite":5,"cost":{"total":0.003}},"timestamp":"2026-12-03T12:00:03.000Z"}}
```
