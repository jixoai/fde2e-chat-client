# fde2e-chat-client

Fork of [deepseek-ai/chat-demo](https://github.com/deepseek-ai/chat-demo), deployed at
[chat.fde2e.com](https://chat.fde2e.com). Still a pure static frontend: no application
backend is required.

Fork changes:

- Default gateway is the Anthropic-compatible `https://fde2e.aiweb.xin` (`/v1/messages`,
  `/v1/models`); `API_ORIGIN` overrides it at build time.
- Runtime config comes from Hive: `GET https://hive.fde2e.com/api/chat/public-config`
  (`CHAT_CONFIG_URL` overrides). When an admin enables it in Hive (`/apps/chat`), visitors
  chat without entering a key; otherwise the browser-local key in Settings is used.
- Single-file HTML mini-apps run in a sandboxed iframe with a postMessage bridge: the AI
  can drive them through DOM/semantic tools, apps can push chat messages or call the
  model. See [MINIAPP.md](MINIAPP.md).
- Removed DeepSeek-only backend features that the gateway does not expose (files API,
  auto titles, ASR/TTS voice input/read-aloud, location settings); attachments are sent
  inline as image/text blocks.

## Features

- Multiple conversations with renaming, deletion, prompt editing, regenerate, and message
  branch switching (stored locally in IndexedDB).
- Streaming replies, thinking, smart web search with citations, stop/continue.
- Inline image/text attachments (paste, drag and drop, picker); Markdown, syntax
  highlighting, KaTeX, Mermaid.
- Simplified Chinese and English, light/dark themes, model picker, mini-app panel.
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

The API key (when configured locally) and settings live in the browser's localStorage.
Conversations and attachments are stored in IndexedDB, isolated by browser profile and
site origin. Messages, inline attachments and mini-app bridge actions are sent to the
configured API service; mini-app files stay in IndexedDB (`fde2e-miniapp`).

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
    config.ts          Runtime config (Hive public config → local key fallback)
    markdown/          Markdown parsing, syntax highlighting, and diagrams
  utils/               Shared utilities
```

## License

[MIT](LICENSE). The build copies the license to `dist/LICENSE`; include it when
distributing the app. Third-party dependencies are subject to their own licenses.
