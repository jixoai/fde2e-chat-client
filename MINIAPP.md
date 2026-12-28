# Single-file HTML mini-app protocol

`fde2e-chat-client` can host single-file HTML apps ("小程序") inside a sandboxed
iframe (`sandbox="allow-scripts"`, `srcdoc`, opaque origin). Everything runs in
the browser: the host injects a small runtime, exposes the app to the AI as
tools, and relays messages in both directions via `postMessage`. There is no
application backend.

## Import and storage

- Import an `.html` / `.htm` file from the "小程序" panel. Files are validated
  (single file, no relative/resource URLs, size ≤ 4 MB) and stored in IndexedDB
  database `fde2e-miniapp` (store `apps`).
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

// Host → model call (non-streaming, thinking disabled, text result)
const { text } = await window.FDE2E_HOST.call("chat", {
  prompt: "用四个字回答：你好吗？",
  system: "可选系统提示词",
  maxTokens: 64,
});

// Ask the host to append a user message to the active conversation and start
// streaming an AI reply. Ignored while a turn is already streaming/busy.
window.FDE2E_HOST.pushChat("来自小程序的消息", { system: "可选" });
```

Call `window.fde2eAnnounceSemantic()` after state changes to let the host
refresh its cached action/state snapshot (the host also polls periodically).

`FDE2E_APP` (fallback `FDE2E_GAME`) is optional: without it, the AI can still
drive the page with DOM tools.

## Tools exposed to the AI

Always available (DOM-level):

- `html_snapshot`, `html_click`, `html_type`, `html_key`, `html_scroll`,
  `html_wait`, `html_focus`

When the open app declares `FDE2E_APP.listActions()`, the host also registers
one tool per action named `app_<6-char app hash>_<action>`. Each action tool
calls `FDE2E_APP.apply(action, args)` inside the iframe. Server-side
`web_search_20250305` is added when the chat's smart-search toggle is on.

The open app's name/title, action list and `getState()` snapshot (≤ 2000 chars)
are injected into the system prompt so the model knows what it can drive. Tool
results are marked untrusted and clamped to 8 KB.

## Message types (host ↔ iframe)

| Type | Direction | Payload |
| --- | --- | --- |
| `fde2e:miniapp:tool` | host → iframe | `{ requestId, tool, args }` |
| `fde2e:miniapp:result` | iframe → host | `{ requestId, ok, result?, error? }` |
| `fde2e:miniapp:ready` | iframe → host | runtime/app ready (host waits before first tool) |
| `fde2e:miniapp:semantic` | iframe → host | action/state changed |
| `fde2e:miniapp:host-call` | iframe → host | `{ requestId, name: "chat", payload: { prompt, system?, maxTokens? } }` |
| `fde2e:miniapp:host-result` | host → iframe | `{ requestId, ok, result?: { text }, error? }` |
| `fde2e:miniapp:push-chat` | iframe → host | `{ text, options?: { system? } }` |

Limits: tool args ≤ 32 KB, tool result ≤ 8 KB, tool timeout 6 s
(`html_wait` 12 s), bridge message ≤ 64 KB, `pushChat` text ≤ 4 KB.

## Host-side chat loop

For each chat turn the host sends the conversation plus tool definitions to
`POST {baseUrl}/v1/messages` (SSE). When the model stops with `tool_use`, the
host executes each client tool (iframe bridge or DOM tool) and appends
`assistant` + `tool_result` messages, repeating up to 8 rounds.

## Runtime configuration

The host resolves its gateway config at startup:

1. If the visitor is signed in to Hive (`POST https://hive.fde2e.com/api/chat/auth/login`),
   the host fetches the user's own Magpie gateway key via `POST /api/chat/key/ensure`
   (created and bound on first use to the default Magpie instance, `fde2e.aiweb.xin`)
   and reads `{ config: { baseUrl, model, models, systemPrompt } }` from
   `GET /api/chat/config`. The key belongs to the logged-in user only; response
   bodies never contain a shared administrator key.
2. Otherwise `GET https://hive.fde2e.com/api/chat/public-config` (built-in default;
   override with `CHAT_CONFIG_URL` at build time) returns model/prompt settings only.
   If a browser-local API key (`chat-demo:api-key`) is configured in Settings, it is
   used as a fallback.
3. With Hive disabled (`HIVE_API_ORIGIN` empty at build time), only the local key
   fallback applies.

`API_ORIGIN` (default `https://fde2e.aiweb.xin`) sets the default gateway, and
`HIVE_API_ORIGIN` (derived from `CHAT_CONFIG_URL`) sets the Hive API origin used for
login and own-key binding.
