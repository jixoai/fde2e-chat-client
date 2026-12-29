# Single-file HTML mini-app protocol

`fde2e-chat-client` can host single-file HTML apps ("小程序") inside a sandboxed
iframe (`sandbox="allow-scripts"`, `srcdoc`, opaque origin). Everything runs in
the browser: the host injects a small runtime, exposes the app to the AI as
tools, and relays messages in both directions via `postMessage`. There is no
application backend.

## Import and storage

- Open a built-in preset from the "小程序" panel (3D Xiangqi human-vs-AI, Gomoku,
  Dou Dizhu, Guandan, dice, math exercise) or import an `.html` / `.htm` file. Presets
  use the same validation/injection/storage path as imports and deduplicate by content
  hash (existing records keep their meta). Files are validated (single file, no
  relative/resource URLs, size ≤ 4 MB) and stored in IndexedDB database `fde2e-miniapp`
  (store `apps`).
- Before rendering, the host injects the bridge runtime script (id
  `fde2e-miniapp-bridge`) and strips any previous copy so reloads are
  idempotent.

## Page API

Inside the iframe, the minimal app contract is:

```js
// Optional: expose semantic actions for the AI (also accepts window.FDE2E_GAME)
window.FDE2E_APP = {
  listActions() {
    return [{ name: "add_todo", description: "添加待办，参数 {text: string}" }];
  },
  getState() {
    return { todos: [] };
  },
  apply(action, args) {
    // mutate UI/state, return a JSON-serializable result
    return { ok: true, state: this.getState() };
  },
};

// Host → model call: runs through the active chat session; creates one if none.
// The prompt is appended as a normal user message and the reply streams like any
// other turn; resolves with the assistant text once that reply settles.
// Sessions/messages live in the browser (IndexedDB) — there is no server-side store.
const { text } = await window.FDE2E_HOST.call("chat", {
  prompt: "用四个字回答：你好吗？",
  system: "可选系统提示词",
  maxTokens: 64, // per-request max_tokens cap (1..1024); thinking/search follow user settings
});

// Ask the host to append a user message to the active conversation and start
// streaming an AI reply. Ignored while a turn is already streaming/busy.
window.FDE2E_HOST.pushChat("来自小程序的消息", { system: "可选" });

// Structured notice card (preferred for games / AI turns):
// - `title` / `text` are shown to the user (card header + body);
// - `command` is an instruction for the model only and is NEVER rendered to the user;
// - `kind` is one of info | move | result | hint | error (default info);
// - `app` is optional (the host always normalizes it to the calling instance's appId).
// By default the notice also triggers a normal model turn in the instance's session
// (that turn sees the session's running-instance app_<token>_* semantic tools, including
// analyze/move); pass options.run=false to only append the card. Resolves after the
// turn settles with { ok: true, sessionId, toolsCalled } (toolsCalled = number of
// tool_use blocks in the assistant reply), or rejects with a stable error code:
// CHAT_FAILED (invalid payload/normalization or model failure), CHAT_BUSY (session is
// streaming), RATE_LIMITED, HOST_TIMEOUT, HOST_UNAVAILABLE, API_KEY_FAILED,
// INSUFFICIENT_POINTS, HTML_APP_STALE (instance stopped while pending).
const { sessionId, toolsCalled } = await window.FDE2E_HOST.notify(
  {
    title: "玄枰",
    text: "轮到智能体思考",
    command: "请调用 app_<token>_move 工具走棋（先用 app_<token>_analyze 演算）",
    kind: "move",
  },
  { run: true }
);
```

Call `window.fde2eAnnounceSemantic()` after state changes to let the host
refresh its cached action/state snapshot (the host also polls periodically).

`FDE2E_APP` (fallback `FDE2E_GAME`) is optional: without it, the AI can still
drive the page with DOM tools.

## Tools exposed to the AI

Always available (DOM-level):

- `html_snapshot`, `html_click`, `html_type`, `html_key`, `html_scroll`,
  `html_wait`, `html_focus`

When a running app declares `FDE2E_APP.listActions()`, the host registers one tool per
action named `app_<6-char app hash>_<action>` for each running instance across all
sessions (up to 4 per session). Each action tool calls `FDE2E_APP.apply(action, args)`
inside that instance's iframe: AI tool loops resolve the target by `ctx.sessionId`
(the session running the loop, including background sessions), falling back to the
active session when no session context is given. `buildTools(sessionId)` exposes
`app_*` only for the instances of that session and `html_*` only when that session
has a running instance, so a session without instances never sees miniapp tools.
Server-side `web_search_20250305` is added when the chat's smart-search toggle is on.

The request session's running apps (name/title, action list and `getState()` snapshot
≤ 2000 chars) are injected into the system prompt so the model knows what it can drive.
HTML/DOM tool results are marked untrusted and clamped to 8 KB.

### Session runtime (multi-instance)

- Apps run *per session*: `runMiniAppInSession(appId, sessionId)` creates an instance
  (`instanceId = `${sessionId}::${appId}``, idempotent for the same app+session).
  A session may run at most **4** apps (`MAX_MINIAPP_PER_SESSION = 4`); a 5th returns
  `{ ok: false, code: 'MINIAPP_LIMIT_REACHED', message }`. Stopping an instance frees
  the slot; each app in a session has its own sandboxed iframe and postMessage channel
  (routed by `event.source`, so tools/events never cross instances).
- Running an app in a session automatically puts that session into **background
  running** (in-memory only, cleared on reload; pinned/closed via the sidebar menu or
  the `session_set_background` tool). Sessions with conversation activity also join
  background running for the current browser visit; the user can close a background
  session without deleting it. After the user closes it, streaming/activity alone does
  not re-add it; a **new message** (user send, event injection, push-chat or host-call),
  running an app in it, or a manual pin brings it back.
- `deliverMiniAppEvent({ from: 'miniapp:<appId>', ... })` delivers `fde2e:miniapp:event`
  to every running instance of that app across sessions; without `from` it goes to all
  instances in the active session.
- Legacy single-instance fields (`useMiniApp.activeId/record/status/...`) still mirror
  the active session's most recent instance for old components.

### Agent tools (WebMCP registry)

All tools live in the unified registry (`getChatToolDefs()` feeds the AI loop and
`window.FDE2E_WEBMCP.listTools()/call()` inside the iframe): `html_*`, `app_*`, `trade_*`,
`someevents_*`, plus the agent runtime tools below (results are JSON strings clamped
to 8 KB; `source: 'custom'`; `miniapp_list`/`miniapp_get` set `markUntrusted: true` so
page-editable fields/source are returned with `untrusted: true`; AI tool results are
never restricted by the iframe whitelist):

- Mini-app manager: `miniapp_list`, `miniapp_get {id, includeHtml?}`,
  `miniapp_create {html, name?, description?}`, `miniapp_update {id, name?, description?, html?}`
  (metadata and/or source; source re-validated + re-injected, id kept), `miniapp_delete {id}`
  (stops running instances first), `miniapp_run {id, sessionId?}` (defaults to the active
  session; when there is no active session a new session — titled with the app name — is
  created and becomes active), `miniapp_stop {appId?, instanceId?, sessionId?}`,
  `miniapp_list_running {sessionId?}`. Stable codes: `E_VALIDATION` (missing/invalid args,
  empty html), HTML validation codes from the injector (`EMPTY_FILE`, `NOT_HTML`,
  `FILE_TOO_LARGE`, `EXTERNAL_RESOURCE`, `UNSAFE_RESOURCE`), `MINIAPP_NOT_FOUND`,
  `MINIAPP_LIMIT_REACHED`, `SESSION_NOT_FOUND` (explicit `sessionId` must exist).
  Deleting a chat session stops all mini-apps running in it and clears its
  background-running marker. Editing metadata/source (`miniapp_update` or the panel)
  refreshes all running instances of that app (`syncInstanceRecord`).
- Background sessions: `session_list {backgroundOnly?}`, `session_send_message {sessionId, text, fromSessionId?}`,
  `session_stop {sessionId}`, `session_set_background {sessionId, background}`. Codes:
  `SESSION_BUSY`, `SESSION_NOT_FOUND`, `NOT_READY`, `SESSION_INJECT_FAILED`,
  `CROSS_SESSION_FAILED`. `fromSessionId` defaults to the session running the current
  tool loop (`ctx.sessionId`, explicit execution context, not the user's active session)
  or `agent`.
- **Iframe security boundary (P0, security-first)**: an iframe is an untrusted page and
  may call only its own DOM/semantic tools:
  - Allowed: `html_*` (DOM tools) and `app_*` (only the semantic tools of the caller
    instance's own appId/actions).
  - Forbidden: all `trade_*` (including `trade_publish`, `trade_order_decrypt`,
    `trade_order_read_delivery`, `trade_create_product`), all `someevents_*` (including
    `query_sub`/`list`/`unsub`/`sub`), all `miniapp_*`, `session_*`, and any other
    custom/future tool. They return `{ error: 'FORBIDDEN' }` and never execute.
  - Cross-instance isolation: iframe `html_*`/`app_*` calls are routed by the caller's
    bound `instanceId`; calling another instance's `app_*` returns `FORBIDDEN`, and a
    missing/invalid caller instance returns `HTML_APP_UNAVAILABLE`.
  - `FDE2E_WEBMCP.listTools()` is filtered for the caller: only `html_*` plus the caller
    instance's own `app_*` tools are returned (e.g. an app with 7 DOM tools + 8 actions
    sees 15 tools); no trade/events/manager/session tools are shown.
  - The AI tool loop (`executeTool` without `iframe: true`) is not subject to this
    whitelist and continues to see all tools (global registry stays 41 tools).

### Cross-session inbox (`session:inbox`)

Every signed-in client keeps exactly one global event subscription
`subid=session-inbox, from=session:inbox, topic=session:inbox` (created once, reused if
already present, ignored on `409 E_SUBSCRIPTION_EXISTS`). `session_send_message`
publishes `{ type: 'session.message', toSessionId, fromSessionId, text, messageId }` to
`session:inbox` whenever signed in (not gated on SSE `connected`) and always falls back
to local routing with the same payload; delivery is deduplicated by `messageId`
(including concurrent in-flight duplicates). The target session (loaded
on demand) receives a `role=user` message with `name = session:<fromSessionId>` and body
`[FROM session:<fromSessionId>]\n<text>`, which triggers a normal AI reply. A busy target
returns `SESSION_BUSY` without interrupting its current turn. The global subscription also
appears in the trade panel's Subscriptions tab (`from=session:inbox`) and cannot be
removed (`someevents_unsub` returns `FORBIDDEN` for `session-inbox`).

## Message types (host ↔ iframe)

| Type | Direction | Payload |
| --- | --- | --- |
| `fde2e:miniapp:tool` | host → iframe | `{ requestId, tool, args }` |
| `fde2e:miniapp:result` | iframe → host | `{ requestId, ok, result?, error? }` |
| `fde2e:miniapp:ready` | iframe → host | runtime/app ready (host waits before first tool) |
| `fde2e:miniapp:semantic` | iframe → host | action/state changed |
| `fde2e:miniapp:host-call` | iframe → host | `{ requestId, name: "chat", args: { prompt, system?, maxTokens? } }` (runs in the active chat session) |
| `fde2e:miniapp:host-result` | host → iframe | `{ requestId, ok, result?: { text }, error? }` |
| `fde2e:miniapp:push-chat` | iframe → host | `{ text, options?: { system? } }` |
| `fde2e:miniapp:notice` | iframe → host | `{ requestId, notice: { app?, title, text, command?, kind? }, options?: { run?: boolean } }` |
| `fde2e:miniapp:notice-result` | host → iframe | `{ requestId, ok, result?: { sessionId, toolsCalled }, error? }` |

Limits: tool args ≤ 32 KB, tool result ≤ 8 KB, tool timeout 6 s
(`html_wait` 12 s), bridge message ≤ 64 KB, `pushChat` text ≤ 4 KB,
host-call prompt ≤ 16 KB, system ≤ 4 KB, maxTokens 1..1024, host-call timeout 60 s,
at most 2 concurrent host-call requests per app; up to 4 running mini-apps per session
(64 KB result cap for `FDE2E_WEBMCP.call`). Notice payload limits: `text` non-empty
≤ 2048 bytes, `title` ≤ 120 bytes, `command` ≤ 2048 bytes, `app` ≤ 64 bytes, `kind`
∈ `info|move|result|hint|error`; invalid notices are dropped and answered with
`{ ok: false, error: 'CHAT_FAILED' }` (never written to the session); timeout 60 s;
at most 4 in-flight notices per iframe (`RATE_LIMITED`), and notices from the same
instance are queued/serialized so two turns never race on one session.

## Structured notices (`fde2e:miniapp:notice`)

1. `FDE2E_HOST.notify(notice, options?)` validates the payload (runtime + host both
   validate `parseNoticeMessage`: requestId syntax, field types, UTF-8 byte caps, kind
   enum, message ≤ 64 KB) and sends `fde2e:miniapp:notice`. The host normalizes
   `app` to the calling instance's `appId` and stores `appName = record.name`.
2. The host appends a `role:'user'` message to the instance's owner session (not the
   global active session, when they differ) with:
   - `content`: `[FROM app:<appName>] <text>` (plus `
[指令] <command>` when `command`
     is present) — this is the model projection (`toRequestMessages`/`toUserParam`);
   - `name`: `app:<appName>` (compatible with existing event-tag/source semantics);
   - `notice`: `{ app, appName, title?, text, command?, kind }` — persisted in the
     session JSON in IndexedDB with no schema migration.
3. Model turn (`options.run !== false`): the host runs the normal streaming reply
   pipeline (`streamReply` with tool loop) in that instance's session. `buildTools`
   and `miniAppSystemContext` are resolved per session: that session's running
   instances contribute their `app_<token>_<action>` semantic tools (including
   `analyze` / `move`) and `html_*`; sessions without instances get neither. Tool
   execution routes `app_*` by `ctx.sessionId` → the session's instance (so background
   sessions work, not only the active one), with `html_*` also routed to that session.
   `toolsCalled` in `notice-result` is the count of `tool_use` blocks in the settled
   assistant reply. A busy session returns `CHAT_BUSY` without appending; gateway
   errors map as host-call (`HOST_TIMEOUT/API_KEY_FAILED/INSUFFICIENT_POINTS/
   RATE_LIMITED/CHAT_FAILED/HOST_UNAVAILABLE`). `options.run=false` appends and
   persists the card only and resolves `{ ok: true, toolsCalled: 0 }` immediately.
   If the gateway is not configured, the card is still written and the result is
   `{ ok: false, error: 'HOST_UNAVAILABLE' }`. Stopping the instance aborts any
   pending notice turn and replies `HTML_APP_STALE` (including late messages from the
   stale iframe).
4. UI: `UserMessage` renders `message.notice` as `MiniAppNoticeCard`
   (`data-testid="miniapp-notice-card"`, `data-kind`, `data-app`): app name + title +
   kind icon in the header, body text only (`notice.text`); `notice.command` is never
   rendered; clicking focuses the still-running instance in that session and opens
   the panel (no-op when unavailable). The legacy `事件 · <name>` tag is suppressed
   for notice messages because the card header carries the source.
5. Model projection guard (`reply.ts`): a notice message with empty `content` is
   assembled from `notice.text` (+ `[指令] notice.command`) instead of being dropped.

## Debug panel

Settings → "小程序调试面板" (localStorage `chat-demo:miniapp-debug`, off by default).
When enabled, an edge-docked floating ball appears; clicking it opens a drawer with:

- log tabs/filter by category (tool, semantic, host-call, notice, push-chat, error, lifecycle),
  ring buffer of the latest 300 entries, secrets (apiKey/token/authorization/password/
  secret/cookie) redacted, payloads clamped;
- manual invocation: call DOM or semantic tools, `pushChat`, reload the active app,
  refresh and inspect the active app snapshot (`getState`/actions).

The panel only instruments the host bridge when the switch is on.

## Host-side chat loop

For each chat turn the host sends the conversation plus tool definitions to
`POST {baseUrl}/v1/messages` (SSE). When the model stops with `tool_use`, the
host executes each client tool (iframe bridge or DOM tool) and appends
`assistant` + `tool_result` messages, repeating up to 8 rounds.

## Runtime configuration

The host resolves its gateway config at startup. Login uses Hive's OIDC
authorization-code flow with PKCE (public client `chat-web`, scopes `openid profile`,
redirect `${origin}/`): the browser saves `state` + `code_verifier` in sessionStorage,
redirects to `https://hive.fde2e.com/oauth/authorize`, exchanges the code at
`POST /oauth/token`, then exchanges the OIDC access token for the chat-site Bearer token
at `POST /api/chat/auth/oidc/exchange`. The OIDC token is held only in memory; the chat
token is stored in localStorage (`chat-demo:hive-token`). There is no password form in
the chat client.

1. If the visitor is signed in to Hive, the host fetches the user's own Magpie gateway
   key via `POST /api/chat/key/ensure` (created and bound on first use to the Magpie
   service bound in Hive config) and reads
   `{ config: { enabled, baseUrl, showModelSelector, model, models: ChatModelConfig[],
   systemPrompt, groupKey }, key, account }` from `GET /api/chat/config`, where
   `ChatModelConfig = { id, displayName, thinkingEffort, maxContextTokens }` (all four
   fields always present; null means unset). The key belongs to the logged-in user only;
   response bodies never contain a shared administrator key.
2. Otherwise `GET https://hive.fde2e.com/api/chat/public-config` (built-in default;
   override with `CHAT_CONFIG_URL` at build time) returns the resolved anonymous
   (`normal` group) model/prompt settings and `groupKey`. If a browser-local API key
   (`chat-demo:api-key`) is configured in Settings, it is used as a fallback.
3. With Hive disabled (`HIVE_API_ORIGIN` empty at build time), only the local key
   fallback applies.

Model behavior: the picker displays `displayName` only (no `(id)` suffix). Thinking on
plus a configured `thinkingEffort` sends `thinking: { type: "enabled" }` and
`output_config: { effort }`; thinking off sends only `thinking: { type: "disabled" }`.
A non-null `maxContextTokens` trims estimated tokens of the oldest full rounds client
side (system prompt/tools counted) while keeping the current question and tool pairing.
`models: []` means use the gateway `/v1/models` list; when Hive supplies models, that
order and any display names from Hive take priority, and missing display names are
filled from `/v1/models`. A remembered model id that is no longer offered falls back to
the configured default (`config.model` → first model → built-in default).

`API_ORIGIN` (default `https://fde2e.aiweb.xin`) sets the default gateway, and
`HIVE_API_ORIGIN` (derived from `CHAT_CONFIG_URL`) sets the Hive API origin used for
login and own-key binding.
