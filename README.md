# fde2e-chat-client

Fork of [deepseek-ai/chat-demo](https://github.com/deepseek-ai/chat-demo), deployed at
[chat.fde2e.com](https://chat.fde2e.com). Still a pure static frontend: no application
backend is required.

Fork changes:

- Default gateway is the Anthropic-compatible `https://fde2e.aiweb.xin` (`/v1/messages`,
  `/v1/models`); `API_ORIGIN` overrides it at build time.
- Users sign in through Hive's OIDC authorization-code + PKCE flow (public client
  `chat-web`, scopes `openid profile`) and exchange the OIDC access token for a chat-site
  Bearer session (`POST /api/chat/auth/oidc/exchange`); the chat page never asks for a
  password directly. On first use Hive binds the logged-in user to the configured Magpie
  service and creates that user's own Magpie gateway key; chat.fde2e.com fetches it per
  session from Hive (`/api/chat/key/ensure`) and never exposes a shared administrator key.
  The anonymous `GET https://hive.fde2e.com/api/chat/public-config` only carries
  model/prompt settings. `CHAT_CONFIG_URL` / `HIVE_API_ORIGIN` override the Hive endpoints
  at build time; an empty `HIVE_API_ORIGIN` disables Hive login and falls back to a
  browser-local key.
- Model configuration comes from Hive: each model entry has `id`, `displayName`,
  `thinkingEffort` (`low`/`medium`/`high`/`xhigh`/`max` or null) and `maxContextTokens`
  (or null). The model picker shows only `displayName` (falling back to `/v1/models`
  display name, then id). When the thinking toggle is on and the selected model defines a
  `thinkingEffort`, the request carries `thinking: { type: "enabled" }` plus
  `output_config: { effort }`; with thinking off only `thinking: { type: "disabled" }` is
  sent. A non-null `maxContextTokens` trims the oldest full conversation rounds before
  sending. The same picker lives in the composer row and can be hidden by Hive
  (`showModelSelector`).
- Built-in single-file HTML mini-app presets (3D Xiangqi human-vs-AI, Gomoku, Dou Dizhu,
  Guandan, dice, math, MBTI personality-perfume test) open from the mini-app panel; Settings → Mini-app debug panel is
  off by default and, when enabled, adds an edge-docked floating ball that opens the debug
  drawer (tool/semantic/host-call/push-chat logs, manual tool calls, push-chat, reload).
- Agent runtime: AI tools can manage local mini-apps (`miniapp_list/get/create/update/
  delete/run/stop/list_running`, stored only in IndexedDB), run up to 4 apps per session,
  and manage running sessions (`session_list/send_message/stop/set_background/request_user_input`)
  which stay pinned to a "Running" section of the sidebar for the current browser visit.
  Running an app or having a conversation puts a session into the Running section
  automatically (in-memory only, cleared on reload). Each sidebar row shows one status
  dot (default blue; breathing blue while streaming; green unread; red session error;
  orange waiting for user input). Cross-session messages go through one global event
  subscription (`session:inbox`).
- Single-file HTML mini-apps run in a sandboxed iframe with a postMessage bridge: the AI
  can drive them through DOM/semantic tools, apps can push chat messages or call the
  model (`FDE2E_HOST.call("chat")` runs through the active chat session, creating one if
  none exists). See [MINIAPP.md](MINIAPP.md).
- Removed DeepSeek-only backend features that the gateway does not expose (files API,
  auto titles, ASR/TTS voice input/read-aloud, location settings); attachments are sent
  inline as image/text blocks.

## Features

- Multiple conversations with renaming, deletion, prompt editing, regenerate, and message
  branch switching (stored locally in IndexedDB).
- Streaming replies, thinking, smart web search with citations, stop/continue.
- Inline image/text attachments (paste, drag and drop, picker); Markdown, syntax
  highlighting, KaTeX, Mermaid.
- Simplified Chinese and English, light/dark themes, composer model picker, mini-app
  panel with presets and debug drawer, fde2e brand mark in the header.
- Import/export of chat history.

## Getting started

Install Node.js 22.12+ and pnpm, then run:

```sh
pnpm install
pnpm dev
```

Open http://localhost:8090.

To build the static site:

```sh
pnpm build
```

The output is written to `dist/` and can be served by any static web server. For local
development against a different config endpoint, set `CHAT_CONFIG_URL` (empty string
disables the remote config fetch) or `API_ORIGIN`.

## Data and storage

The Hive chat session token and settings live in the browser's localStorage; the user's
own Magpie gateway key is kept in memory only for the current page session. Conversations
and attachments are stored in IndexedDB, isolated by browser profile and site origin —
the browser is the source of truth for sessions and messages (the server only relays
model traffic and stores no conversations). Messages, inline attachments and mini-app
bridge actions (including `FDE2E_HOST.call("chat")` turns) are sent to the configured API
service; mini-app files stay in IndexedDB (`fde2e-miniapp`).

History import and export in Settings use ZIP archives. Importing replaces local
conversations/attachments after validation. Settings → Data → Delete all chats clears
local conversations, attachments and drafts; the API key and settings are preserved.

## Development

| Command       | Description                    |
| ------------- | ------------------------------ |
| `pnpm dev`    | Start the development server   |
| `pnpm build`  | Build into `dist/`             |
| `pnpm type`   | Run TypeScript type checks     |
| `pnpm lint`   | Lint with oxlint               |
| `pnpm format` | Format with oxfmt              |

```text
src/
  app/                 Application layout, themes, and global styles
  components/          Chat, settings, mini-app panel, Markdown, and other UI
  i18n/                English and Chinese translations
  services/
    api/               Anthropic-compatible gateway requests, SSE, and protocol types
    chat/              Conversations, tool loop, message branches, storage, import/export
    miniapp/           Single-file HTML validation/injection, iframe bridge, storage, tools
    config.ts          Runtime config (Hive login → own Magpie key → local key fallback,
                       model option normalization/default fallback)
    hive.ts            Hive OIDC (PKCE) login, chat session, own-key + runtime config
    chat/context.ts    Thinking fields (output_config.effort) + context-token trimming
    markdown/          Markdown parsing, syntax highlighting, and diagrams
  utils/               Shared utilities
```

## License

[MIT](LICENSE). The build copies the license to `dist/LICENSE`; include it when
distributing the app. Third-party dependencies are subject to their own licenses.
