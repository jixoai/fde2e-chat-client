# Single-file HTML mini-app protocol

`fde2e-chat-client` can host single-file HTML apps ("小程序") inside a sandboxed
iframe (user HTML runs in an opaque-origin `sandbox="allow-scripts"` document; loaded via a
tiny `data:` bootstrap page + `document.write`, with `srcdoc` only as CSP fallback).
Everything runs in
the browser: the host injects a small runtime, exposes the app to the AI as
tools, and relays messages in both directions via `postMessage`. There is no
application backend.

## Import and storage

- Open a built-in preset from the "小程序" desktop (3D Xiangqi human-vs-AI, Gomoku,
  Dou Dizhu, Guandan, dice, math exercise, MBTI personality-perfume test) or import an `.html` / `.htm` file. Presets
  use the same validation/injection/storage path as imports and deduplicate by content
  hash (existing records keep their meta). Files are validated (single file, no
  relative/resource URLs, size ≤ 4 MB) and stored in IndexedDB database `fde2e-miniapp`
  (store `apps`, DB version 2; upgrade is idempotent and keeps old records).
- **Preset lazy loading**: `MINI_APP_PRESETS` holds metadata only (no `html`); each preset's
  single-file HTML is an independent async chunk (`src/services/miniapp/presetHtml/<id>.ts`,
  built into `dist/static/js/async/preset-<id>.*.js` via `webpackChunkName`).
  `loadPresetHtml(id)` dynamically imports it with an in-memory cache (unknown id rejects
  with `PRESET_NOT_FOUND`, load failure with `PRESET_LOAD_FAILED`); `preloadPreset(id)` /
  `preloadAllPresets()` prefetch via `requestIdleCallback` (fallback `setTimeout`) in
  ascending actual-size order `math-3d → dice-3d → gomoku-3d → mbti → doudizhu-3d → guandan-3d →
  xiangqi-3d`, one preset per idle slice (segmented, never blocking first paint), deduped,
  shared-run with reference counting (each consumer's returned cancel fn only releases its own
  reference; the shared run keeps loading 7/7 while other consumers remain mounted, and stops
  when the last reference is released or `cancelPreloadAllPresets()` is called; panel/desktop
  effect cleanup calls the returned cancel) and retryable after cancel/failure. The main
  bundle does not carry the ~2.1 MB of preset HTML.
- **Re-opening a preset never overwrites your icon**: `importMiniAppFromText` only applies
  `options.icon` to newly created records; existing records keep their custom icon/png/thumb
  (same content hash → same id).
- **Mini-app icons** (local only, no server): every record may carry `icon: MiniAppIcon`
  (`generator:'vitro-web'`, `version:1`, `layers: IconLayer[]`, cached `png` 256 + `thumb` 128;
  `MAX_ICON_PNG_CHARS = 4 MB` dataURL is only the validation ceiling for stored caches — the
  persisted cache is now rendered at `ICON_CACHE_PNG_SIZE = 256` because every `<AppIcon>`
  consumer is ≤72px (header 24 / Dock 28 / desktop 64, all served by `thumb`), so the old 1024
  PNG (1.05–1.16 MB binary each) was write-only; `renderIconToPng(icon, 1024)` is still
  available on demand. Only local IndexedDB, never sent to a server and never placed in tool
  results). `<AppIcon icon? appId name size>` picks `thumb` for small sizes (≤72px:
  header/Dock/desktop 64), falls back to on-demand render, and when a record has no icon uses a
  name-initial gradient squircle rendered as an inline SVG `squirclePathD(1024)` fill (no CSS
  `border-radius`/`clip-path` — a circular radius would clip the continuous corner; the PNG/占位
  silhouette is the squircle path itself). The built-in liquid-glass generator
  (`src/services/miniapp/iconGen/`) renders with the **real Liquid Composer pipeline** (`lc/`,
  MIT): `lc/shaders.ts` carries the reference GLSL verbatim (JFA seed/jump-flood/field SDF +
  separable Gaussian blur + `liquidGlass.frag.glsl` refraction/RGB dispersion/VCM lights),
  `lc/LiquidGlass.ts` is the reference `LiquidGlassRenderer` (RGBA16F ping-pong, RG16UI SDF,
  scissored layer-frame blur), `lc/render.ts` adapts the reference `IconRenderer` steps (layer
  drop shadow = ring dilation + blur, bevel inner rim/dome/inner shadow/outer border, chiclet edge
  highlights, squircle `destination-in` mask + 1.2px feather, sequential layer compositing with a
  running background). Backgrounds come from Paper Shaders
  (`paperShaders.ts` → `meshGradientFragmentShader`, deterministic static frame, optional
  `fill.mesh` 1–10 colors + meshDistortion/meshSwirl/meshGrainMixer/meshGrainOverlay/meshFrame,
  from/to gradient fallback); content layers are Path2D rasters placed in the 74% glyph safe area;
  `glassPresets.ts` holds the three shared recipes (back slab / crisp front / single glyph).
  Glass transparency is carried by `glass.density` (body content alpha, 1 = opaque = Liquid Composer
  behaviour): the silhouette mask stays alpha=1 so the SDF, bevel rim, and drop shadow keep full
  strength while the body lets the refracted background through — fading `layer.opacity` instead
  dims the highlights too, which reads as a translucent white coating instead of glass.
  `scripts/icongen-glass-verify.mjs` is the quantitative gate: a fully transparent body over a
  concentric-ring source must compress ring spacing (20px → ~10px, ±6% when refraction is off) and
  a mid-gray body must show an edge highlight band (+25 levels) that disappears with specular=0;
  it also asserts WebGL2 + HDR float targets, zero silent fallbacks, and a visible downward shadow
  (`shadow=1` must darken the band under the shape by ≥12 levels on white, with the top band nearly
  unchanged) — the specular threshold is `+25`, the measured value is `+42`.
  Deviations from the vendored engine (all deliberate, each needed by the product model):
  (a) an extra optional `maskSource` argument / `maskTex` target so the silhouette mask can differ
  from the translucent body (`density`); (b) `buildSdf` blurs `maskTex` instead of `layerTex`;
  (c) a `hasHdrTargets` getter for probe observability; (d) the background upload always generates
  mipmaps and its cache key tracks that; (e) the following mip fix. The blur targets (`texA`/`texR`) use
  `LINEAR_MIPMAP_LINEAR`, and the reference only calls `generateMipmap` when `ceil(radius·3) > 24`;
  with a small blur radius the mip chain is incomplete and sampling returns `(0,0,0,1)`, so the
  glass background turned black/gray at 64–256px (and on drivers that enforce completeness). We now
  always generate the mip chain for the background upload and both blur targets, which makes the
  body colour identical at 64/128/256/512/1024 (verified by a one-off density×size sweep; the
  committed gate covers the same idea via `icongen-preview.mjs`'s multi-size outline assertions).
  Without WebGL2 the same pipeline runs its reference no-refraction branch (shadows/bevel/chiclet/
  squircle kept). `squircle.ts` is the Apple continuous corner (0.26×size, straight edge → cubic
  ease-in → arc → cubic ease-out, same construction as Liquid Composer `traceSquircle`) on a 1024
  canvas; `kubai.ts` loads the
  committed kubai indexes (`kubaiCatalog.json`/`kubaiPaths.json` line + `kubaiDuotoneCatalog.json`/
  `kubaiLayers.json` duotone layers, generated by `scripts/gen-kubai-index.mjs` from
  `kubai-icons@0.38.0` MIT) as on-demand JSON chunks —
  no `.pnpm` hardcoded paths and no per-icon chunk explosion; `kubai.ts` never caches a failed
  index load as null — a failed first chunk load returns null and retries on the next call;
  kubai icons are OPTIONAL REFERENCE ARTWORK for the AI (prefer writing your own SVG path that fits
  the app's meaning; kubai is a fallback/reference library, not a requirement). kubai **duotone**
  icons are layered (2..7 semantic layers; `back:true` is kubai's lighter *tone* marker and is NOT
  guaranteed to be layer 0 — `playing-cards` has its back tone on layer 1 — so presets pick the
  translucent slab material by that tone, not by z-order, and the rest render as crisp foreground);
  `loadKubaiLayers(name)` + `searchKubaiDuotoneIcons`
  expose them, `miniapp_generate_icon base:{kind:'kubai-layers',name}` renders a multi-layer glass
  recipe (translucent back glass + crisp foreground glass), and the 7 built-in presets are now
  multi-layer duotone glass composites; the IconDesigner's `kubai-layers` mode previews them.
  Glyph target ratio is 0.74 of the canvas (was 0.64 — Owner said the margins were too large);
  `validate.ts` whitelist validation — unknown fields are rejected with `E_VALIDATION` +
  location path) renders deterministically to PNG (`renderIconToPng(icon, size)`; cache key
  `iconSpecHash`; internal render cache is LRU 16). Glass rendering is the Liquid Composer engine
  ported verbatim (MIT, Copyright (c) 2026 Eddu, https://github.com/frontedu/liquid-composer);
  continuous-corner outline construction is shared with the same project and Vitro
  (MIT, https://github.com/jhao941/Vitro). The 7 built-in presets ship designed icons
  (`PRESET_ICONS` in `presetIcons.ts`), imported with `importMiniAppFromText(..., { icon })`
  (new records only) and written via `updateMiniAppIcon(id, icon, png)`.
- **Desktop wallpaper**: `MiniAppDesktop` mounts a live `@paper-design/shaders` Mesh gradient
  (`mountPaperMeshWallpaper` → `ShaderMount(meshGradientFragmentShader)`) behind the desktop
  (`data-testid="miniapp-desktop-wallpaper"`): starts at 1× speed on entry, drops to 0.1× after
  4 s, theme-aware colors, reduced-motion renders one static frame, disposed on unmount/theme
  change; CSS gradient stays as the pre-mount/fallback layer.
- **Bottom Dock & desktop**: the panel's top tabs are replaced by a bottom Dock
  (`data-testid="miniapp-dock"`, `role="tablist"` moved to the bottom) that shows only icons
  (`<AppIcon size=28>`, no titles), switches instances on click, keeps per-instance
  `data-testid="miniapp-instance-tab"`/`data-instance-id`/`data-app-id`/`data-status`/
  `aria-selected`, a hover suspend button (`miniapp-tab-suspend`, `IconPauseOutline16`), a
  hover close (`miniapp-instance-close`), a suspended grey dot
  (`miniapp-tab-suspended-dot`), and a `+` (`miniapp-open-list`). A always-visible desktop
  home button sits at the left of the Dock (`data-testid="miniapp-dock-desktop"`) and a
  matching home button in the panel header on desktop (`miniapp-open-desktop`); both switch
  to the desktop without stopping or unloading running instances (iframes stay stashed). The
  panel **defaults to the desktop when opened** (including re-opening with running instances;
  explicit focus requests such as `miniapp_run`/notice cards still jump to the target
  instance view). The header toggle button (`miniapp-toggle-list`) reads "桌面" in the
  instance view and "返回运行" on the desktop; the desktop title is "小程序桌面".
  Overflow scrolls horizontally with hidden scrollbars and MagicUI-style edge fade masks driven by
  `data-can-scroll-left/right`; order defaults to join order and long-press (~500 ms) drag
  reorders (pointer move swap, pointer up persists `localStorage['chat-demo:miniapp-dock-order']`
  = appId array; new instances append; keyboard `Alt+ArrowLeft/Right`; pure helpers
  `moveDockItem`/`sortDockInstances` in `components/miniapp/dockOrder.ts`). The panel header shows
  the selected instance's icon + name. The list view is an iOS/Android home-screen-style
  `MiniAppDesktop` (`data-testid="miniapp-desktop"`, grid `repeat(auto-fill, minmax(76px, 1fr))`,
  64px squircle icons + names, top search, import, presets section, my-apps section with
  run-on-click and hover/long-press menu to edit icon (`IconDesigner`), edit metadata, delete;
  empty/loading/error states; a later `loadMiniApps` failure does not mask an already-loaded
  list — the error state only shows when the app list is still empty). The app menu is
  rendered via `createPortal(..., document.body)` with `position: fixed` and viewport
  clamp/flip from `useAnchoredPosition`/`useDismiss` (`base/anchored.ts`) so it is never
  clipped by the desktop `.scrollArea` or panel (left/right/bottom rows all stay inside the
  viewport); it is keyboard accessible (first item focused on open, ArrowUp/Down/Home/End
  cycle, Esc closes and returns focus to the trigger, outside click dismisses). The menu
  trigger is an always-visible low-opacity ellipsis button on each app card; testids
  `miniapp-app-menu`, `miniapp-app-menu-trigger`, `miniapp-edit-icon-button`,
  `miniapp-edit-button`, `miniapp-delete-button` are preserved.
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

// Structured notice card v3 (runtime v7; preferred for games / AI turns / game events):
// - `name` (required, ≤120 bytes) is the event/tool name, e.g. "黑方落子";
// - `description` (required, ≤2048 bytes) is the full description (accordion + model context);
// - `shortDescription` (optional, ≤240 bytes) is the short card text (preferred over `text`);
// - `text` (optional, ≤2048 bytes) is a short-text fallback (derived: shortDescription || text || description);
// - `command` is an instruction for the model only and is NEVER rendered to the user;
// - `kind` is one of info | move | result | hint | error (default info);
// - `app` / `instanceId` are optional (host always normalizes app to the calling instance's appId,
//   and binds instanceId to the calling instance's UUID — a page-supplied other UUID is ignored).
// By default the notice also triggers a normal model turn in the instance's session
// (that turn sees the session's running-instance app_<token>_* semantic tools, including
// analyze/move); pass options.run=false to only append the card (game events: human moves).
// options.hidden=true (protocol v3): the notice is still written to the session and still
// triggers the model turn / enters model context (projection text unchanged), but it is NOT
// rendered as a card in the chat message list (the UI filters hidden notices; no card click
// focus). `hidden` is independent of `run` (hidden triggers normally use run:true).
// HIDDEN + run:false semantics (explicit): the notice is written to the session as a user
// message (and enters model context on later turns) but renders NO card and triggers NO model
// turn — it is a model-context-only event. Use `run:false, hidden:false` for visible cards
// without a turn, and `run:true, hidden:true` for invisible AI-turn triggers.
// Resolves after the turn settles with { ok: true, sessionId, toolsCalled } (toolsCalled = number
// of tool_use blocks in the assistant reply), or rejects with a stable error code:
// CHAT_FAILED (invalid payload/normalization or model failure), CHAT_BUSY (session is
// streaming), RATE_LIMITED, HOST_TIMEOUT, HOST_UNAVAILABLE, API_KEY_FAILED,
// INSUFFICIENT_POINTS, HTML_APP_STALE (instance stopped while pending).
const { sessionId, toolsCalled } = await window.FDE2E_HOST.notify(
  {
    name: "黑方落子",
    description: "黑方炮二平五（[7,1]->[7,4]）· 第 1 手；局面 FEN rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RNBAKABNR w - - 0 1",
    shortDescription: "黑方 炮二平五 · 第 1 手",
    command: "请调用 app_<token>_move 工具走棋（带 instanceId=<uuid>；先用 app_<token>_analyze 演算）",
    kind: "move",
  },
  { run: true }
);

// AI turn trigger (model-facing only, never rendered as a card):
await window.FDE2E_HOST.notify(
  {
    name: "轮到白方落子",
    shortDescription: "轮到白方落子 · 第 2 手",
    description: "当前棋盘（B=黑，W=白，.=空）：\nrow 00: ...",
    command: "请调用本小程序的 place 语义工具（…app_*_place…，带 instanceId=<uuid>）落子",
    kind: "move",
  },
  { hidden: true }
);

// Running-instance UUID (host posts fde2e:miniapp:identity on attach/ready):
const instanceId = window.FDE2E_HOST.instanceId; // e.g. "2b1e6c4a-…" (empty until identity arrives)
```

### Notice cards: `FDE2E_HOST.notify` (AI game turns + game events, protocol v3 / runtime v7)

Built-in game presets no longer drive AI moves by parsing text JSON from
`FDE2E_HOST.call("chat")`. Instead the page sends a structured notice (protocol v3;
`options.hidden` added in runtime v7):

```js
// Host validates and writes a user-visible notice card into the instance's session,
// projects `[FROM app:<appName>] <name>｜<description>` (+ `[实例] <instanceId>` when present,
// + `[指令] <command>` when command is set) to the model, runs one model tool-loop turn, then resolves.
const res = await window.FDE2E_HOST.notify({
  app: "xiangqi-3d",             // preset id (host normalizes to the calling instance)
  name: "黑方落子",               // event/tool name (required, non-empty, ≤ 120 bytes)
  description: "…FEN + board…",  // full description (required, non-empty, ≤ 2048 bytes)
  shortDescription: "轮到黑方落子 · 第 1 手", // optional short card text (≤ 240 bytes), preferred on the card
  text: "轮到黑方落子 · 第 1 手", // optional fallback short text (≤ 2048 bytes)
  kind: "move",                  // info | move | result | hint | error
  command: "请调用本小程序的 move 语义工具（…app_*_move…，带 instanceId=<uuid>）走棋；…", // model-only, ≤ 2KB, never rendered on the card
}, { run: true });               // run=false writes the card without a model turn (used for human-move events);
// AI turn triggers pass { run: true, hidden: true } (written to session + model context, not rendered as a card)
// resolves { ok: true, sessionId, toolsCalled } or rejects with a stable code prefix:
// HOST_UNAVAILABLE / HOST_TIMEOUT / CHAT_BUSY / CHAT_FAILED / HOST_STALE / API_KEY_FAILED / ...
```

Event notifications (protocol v3, runtime v7) per preset:
- **Human/opponent move or play**: each human move/play emits a `kind:'move'` event notice
  (`name` = event, e.g. 「黑方落子」「红方走棋」「你出牌」「你进贡」, `shortDescription` = notation,
  `description` = notation + board/FEN/hand facts) with `options.run=false` (card only, never
  triggers a model turn; `options.hidden` is not set → visible card). AI actions are covered by
  their own AI-turn trigger — no duplicate event.
- **Game result**: every finished game (win / draw / resign / deal end) emits a `kind:'result'`
  notice (`name` like 「黑方胜 · 横向五连」「黑方胜 · 将死」「和棋 · 双方同意」「地主胜」「我方获胜」,
  `shortDescription` + `description` summary, `command` asking for a wrap-up, `options.run=true`
  so the agent can summarize; visible card, not hidden). Per-instance queue keeps it ordered
  after any in-flight AI turn. In Gomoku a winning human move emits **both** the 「黑方落子」
  event (`run:false`) and the 「黑方胜 · 横向五连」 result notice (`kind:'result'`, `run:true`) —
  in that order, and no AI-turn trigger follows.
- **AI turn trigger** (model-facing only): `name` is 「轮到…」 (`轮到白方落子` / `轮到黑方落子` /
  `轮到青岚叫分` / `轮到阿策出牌`…), never an internal "思考中" status and no longer a
  user-visible event name like 「白方落子」; `shortDescription` is the short turn fact (keeps
  「轮到…」); `description` is pure facts (board/FEN/hand state, no tool instructions); `command`
  is the tool instruction (includes `instanceId=<uuid>`). Sent with `options.hidden: true`
  (and default `run:true`) so it enters the session and model context but is **not rendered as
  a card** in the chat stream — the model's own turn trigger is not a user-visible event.
  Ordering: in a human action that hands the turn to the AI, the human event notice (`run:false`)
  is sent **before** the hidden AI-turn trigger (`run:true`) so host-side serialization preserves
  the move order (Gomoku `placeOnBoard` emits the human event first, then `scheduleAi()`).

The model responds by calling the instance's semantic tools (`app_<token>_move`,
`app_<token>_place`, `app_<token>_bid|play|pass|tribute|return`, and the read-only
`app_<token>_analyze`), optionally with `instanceId` for exact routing. Each preset's AI turn
applies **at most one** legal tool action (repeat/late calls are rejected as
`busy` / `MOVE_ALREADY_APPLIED`); if the model only replies with text, the turn stays pending
and the user can retry. The legacy `call("chat")` / `pushChat` APIs remain available for
non-game pages.

## Built-in game presets

All game presets stay single-file (≤ 4 MB, no external URLs) and pass
`validateSingleFileHtml` + `injectHtmlApp`. `listActions()` entries may carry
`title` (tool display name, e.g. 「落子」「走棋」「出牌」) and `shortDescription`
(short tool/card text); the host renders `app_*` tool descriptions as
`<title>：<description>（<shortDescription>）`.

| Preset | Semantic actions (count) | AI turn | `analyze` + 💡 hint |
| --- | --- | --- | --- |
| `xiangqi-3d` (玄枰 · 3D 中国象棋) | `new_game`, `move`, `set_engine`, `load_fen`, `undo`, `resign`, `draw`, `flip`, `analyze` (9) | `notify({kind:'move', name:'轮到黑方落子', shortDescription:'轮到黑方落子 · 第 N 手', description: FEN/行棋方/将军/实例 UUID, command: FEN + board + legal moves + tool instructions + instanceId}, {hidden:true})`; model calls `move`; human moves emit `红方走棋`（`run:false`）; resign/draw/checkmate emit `kind:'result'` | worker-side `analyze {fen?}` → `legalMoves`, `captures`, `hanging`, `threats`, `inCheck`, `status`, `bestMoves` (top 5 local scoring, 1-ply lookahead). Button `data-testid="xiangqi-hint-button"` + panel `xiangqi-hint-panel` |
| `gomoku-3d` (五子棋 · 3D) | `place`, `undo`, `reset`, `new_game`, `resign`, `draw`, `set_mode`, `set_tier`, `analyze` (9) | `notify({kind:'move', name:'轮到白方落子', shortDescription:'轮到白方落子 · 第 N 手', description: 当前棋盘, command: 15×15 board + coordinates + empty points + tool instructions + instanceId}, {hidden:true})`; model calls `place`; human moves emit `黑方落子`（`run:false`） first, then the hidden AI trigger (human event precedes trigger); win/draw/resign emit `kind:'result'`（`黑方胜 · 横向五连` etc., `run:true`） | local `analyze {cells?, side?}` → `winNow`, `mustBlock`, `threats`, `bestPoints`/`recommended` top 8/3. Button `data-testid="gomoku-hint-button"` + tip bar `gomoku-hint-panel` + board highlight |
| `doudizhu-3d` (斗地主 · 3D) | `bid`, `play`, `pass`, `suggest`, `restart`, `analyze` (6) | `notify({kind:'move', name:'轮到青岚叫分|轮到青岚出牌', shortDescription, description: 座位/阶段/手牌/各家手数, command: seat + phase + hand ids + legalActions + tool instructions + instanceId}, {hidden:true})`; model calls `bid`/`play`/`pass` (seat-aware); human bid/play/pass emit events（`run:false`）; deal end emits `kind:'result'`（`地主胜`/`农民胜`） | read-only `analyze {seat?}` → `legalActions`, `suggestion`, `handCounts`, `humanTurn`. Hint button keeps `suggest` highlight, `data-testid="doudizhu-hint-button"` |
| `guandan-3d` (掼蛋 · 3D) | `play`, `pass`, `tribute`, `return`, `next_deal`, `restart`, `suggest`, `analyze` (8) | `notify({kind:'move', name:'轮到阿策出牌|轮到阿策进贡|轮到阿策还贡', shortDescription, description: 座位/阶段/手牌/级牌/各家手数, command: seat + phase + hand ids + candidates/legalPlays + tool instructions + instanceId}, {hidden:true})`; model calls `play`/`pass`/`tribute`/`return` (seat-aware); human actions emit events（`run:false`）; deal end emits `kind:'result'`（`我方获胜`/`对方获胜`/`打 A 过关`） | read-only `analyze {seat?}` → `legalActions`, `suggestion`, `handCounts`. Hint button keeps `suggest`, `data-testid="guandan-hint-button"` |
| `dice-3d` (摇骰子 · 3D) | `roll`, `set_count`, `reset`, `new_game` (4) | none (no host AI) | none |
| `math-3d` (加法练习 · 3D) | `solve`, `clear`, `reset`, `set_mode`, `next` (5) | none (no host AI) | none |

Game presets read `FDE2E_HOST.instanceId` (running-instance UUID) and include
`instanceId=<uuid>` in their `command`; `notify` payloads carry `instanceId` when available
(the host also binds it to the calling instance regardless).

`analyze` is always read-only: it returns structured data (and does not mutate board/cards
or trigger the AI). The 💡 buttons call `FDE2E_GAME.apply('analyze')`, display readable
recommendations/danger hints, toggle off on a second click, and leave `getState()`
unchanged.

Environment API (`FDE2E_HOST.env`): mini apps always run in a phone-like viewport —
full-screen portrait on mobile (~390×844) and a ~480px-wide side panel on desktop
(height ~900). Build for portrait/narrow layouts (`100dvh`/`svh`, `clamp()`,
portrait media queries) and read live container size from:

```js
const { width, height, orientation, device } = window.FDE2E_HOST.env // device: 'mobile' | 'desktop'
window.addEventListener("fde2e:miniapp:env", (e) => {
  // e.detail = { width, height, orientation, device }
})
```

`FDE2E_HOST.env` is a live getter computed from the iframe's own
`innerWidth`/`innerHeight` (`orientation` is `portrait|landscape`, `device` is
`mobile` when width < 768). The runtime listens to `resize` (and orientation
media query) and dispatches the `fde2e:miniapp:env` custom event when the size
changes; it also posts `{type:"fde2e:miniapp:env", env}` to the host, and the
host may send an env hint (`device`/container size) to the iframe.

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
  with a stable **UUID** `instanceId` (generated once per `(sessionId, appId)` via
  `crypto.randomUUID()` / random-hex fallback; not the old `sessionId::appId` composite).
  Re-running the same app in the same session is idempotent and returns the same UUID;
  a different session (or re-run after stop) gets a fresh UUID. A session may run at most **4**
  apps (`MAX_MINIAPP_PER_SESSION = 4`); a 5th returns `{ ok: false, code: 'MINIAPP_LIMIT_REACHED',
  message }`. Stopping an instance frees the slot and clears its UUID mapping; each app in a
  session has its own sandboxed iframe and postMessage channel (routed by `event.source`, so
  tools/events never cross instances).
- **Instance identity**: when a frame is attached and when the runtime announces `ready`, the
  host posts `{ type: 'fde2e:miniapp:identity', instanceId }` to the iframe; the runtime stores
  `window.__FDE2E_INSTANCE_ID__` and exposes `FDE2E_HOST.instanceId` (empty until received) for
  pages that want to put the UUID into a `notify` command.
- **Explicit instance routing**: `notify` binds `instanceId` to the calling instance's UUID
  (a page-supplied different `instanceId` is ignored; external AI/tool calls into
  `runMiniAppNotice` may pass an explicit `instanceId`). Semantic tools `app_*`, DOM tools
  `html_*` and `miniapp_screenshot` accept an optional `instanceId` argument: when given it is
  routed strictly to that UUID and an unknown UUID returns `TARGET_NOT_FOUND` (no fallback).
  `instanceId` is stripped from the arguments forwarded to the page's `apply`/DOM handlers.
  `miniapp_run` returns `{ok, sessionId, instanceId(UUID), appId, name}`; `miniapp_list_running`
  and `miniapp_stop` use the UUID. The system prompt lists `实例 UUID：<uuid>` per instance and
  asks the model to pass `instanceId=<uuid>` when several instances run concurrently; notice
  projections add an `[实例] <uuid>` line and commands embed `instanceId=<uuid>`.
- **`miniapp_run` activates the target session's right-side panel** (Owner 2026-12-31):
  after the run succeeds (including the idempotent re-open path), the tool calls
  `activateMiniAppSessionPanel(instanceId, sessionId)` — selects the target session when it is
  not the current `activeId` (`selectSession`), opens the panel (`setMiniAppPanelOpen(true)`;
  desktop expands the right drawer, mobile shows the full-screen mini-app shell), and requests
  focus for the instance (`requestMiniAppFocus`, which bumps `focusNonce`). `useMiniApp.focusedInstanceId`
  mirrors the focused instance reactively so `MiniAppPanel` selects that tab and exits the list
  view; the panel consumes a focus request by nonce, so unrelated instance updates (ready/semantic)
  never close the list. Direct `runMiniAppInSession` callers (UI `openMiniApp`/panel/notice card,
  `runHostChat` host-call paths) are unchanged and do not switch `activeId` or open the panel by
  themselves; only the explicit `miniapp_run` tool performs the activation. A failed run (e.g.
  `SESSION_NOT_FOUND`) does not switch sessions or open the panel.
- Running an app in a session automatically puts that session into the sidebar's
  **Running** section (in-memory only, cleared on reload; pinned/closed via the sidebar
  menu or the `session_set_background` tool). Sessions with conversation activity also
  join the Running section for the current browser visit; the user can close a running
  session without deleting it. After the user closes it, streaming/activity alone does
  not re-add it; a **new message** (user send, event injection, push-chat or host-call),
  running an app in it, or a manual pin brings it back.
- **Closing a running session (Owner 2026-12-31)**: the Running-section close button
  (`[data-testid="session-bg-close"]`) uses double confirmation — the first click only
  switches the button to a red "Confirm" state (`data-confirming="1"`, i18n
  `sessionBackgroundCloseConfirm` / `sessionBackgroundCloseConfirmHint`, `aria-label` becomes
  "confirm close running"), resets after ~3 s or on blur, and never closes; the second click
  calls the single choke point `closeRunningSession(sessionId)`
  (`src/services/chat/sessionLifecycle.ts`) which (1) aborts the session's streaming reply
  (`stopReply` → the reply settles as `stopped`), (2) stops every mini-app instance in that
  session (`stopAllMiniAppsInSession`, including `suspended` ones), and (3) removes the
  session from the Running section and marks it `dismissed` (`closeBackgroundSession`).
  It returns `{ stoppedReply: boolean, stoppedApps: number }`.
- **Leave-page guard (Owner 2026-12-31)**: `src/services/chat/runningGuard.ts` exposes the
  pure predicate `shouldWarnBeforeUnload({ streamingIds, instances })` / `hasRunningWork`
  and `useBeforeUnloadGuard()` (mounted in `App.tsx`). Whenever any session is streaming a
  reply or any non-`suspended` mini-app instance is running, the `beforeunload` handler calls
  `event.preventDefault()` and sets `event.returnValue = ''` so the browser shows its native
  leave confirmation; with no running work (or only `suspended` instances) it does not
  intercept. Existing `pagehide`/`visibilitychange` save logic in `bindChatPersistence` is
  unchanged.
- **Mini-app suspend / resume (Owner 2026-12-31)**: a mini-app instance can be *suspended*
  (`status === 'suspended'`, instance fields `suspendedAt` and in-memory `screenshot:
  {dataUrl,width,height,bytes}`, never persisted). `suspendMiniAppInstance(instanceId)`
  first calls `requestMiniAppScreenshot({instanceId})` (hidden slots use the existing
  temp-show path), then releases the iframe/controllers/pending tool requests
  (`disposeInstanceRuntime`) while keeping the session's `instances` entry, and stores the
  PNG screenshot in memory. A screenshot failure (`SCREENSHOT_FAILED`/timeout/etc.) still
  suspends — the slot just renders a gray placeholder without an image. Suspended instances
  still occupy one of the 4 per-session slots and appear in `miniapp_list_running` with
  status `suspended`. In the panel, a suspended slot (`[data-testid="miniapp-suspended"]`)
  shows the grey+blurred screenshot (`filter: grayscale(1) blur(6px)`; gray gradient when
  no image) behind a centered "Run" button (`[data-testid="miniapp-resume-button"]`, i18n
  `miniAppResume`), and the tab carries `data-status="suspended"` plus a static grey dot
  (distinct from the loading spinner). Clicking Run calls `resumeMiniAppInstance(instanceId)`,
  which re-mounts the saved record (`instanceInternals.set` + `ensureInstanceFrameMount`),
  sets status `loading` and clears screenshot/`suspendedAt` (`loading → ready` as the fresh
  iframe loads — a restart, not a resume of old memory). `runMiniAppInSession` / `miniapp_run`
  hitting an existing suspended instance resume it instead of returning a dead instance;
  if that resume fails (e.g. the record was deleted → `MINIAPP_NOT_FOUND`) the suspended
  entry is removed and the run returns `{ok:false, code, message}` (no false success).
  `stopMiniAppInstance` / `miniapp_stop` still remove a suspended instance.
  **UI suspend entry** (Owner 2026-12-31 / review P1-1): the panel has a "Pause" button —
  header action `[data-testid="miniapp-suspend-button"]` for the selected instance, plus a
  per-instance button on each Dock item (`[data-testid="miniapp-tab-suspend"]`, the Dock form
  of the old per-tab suspend button) and split cell (`[data-testid="miniapp-split-suspend"]`)
  — i18n `miniAppSuspend` (zh「挂起」/ en `Pause`) with `miniAppSuspendHint`,
  `IconPauseOutline16`; clicking it calls `suspendMiniAppInstance(instance.instanceId)`
  (disabled while busy / already suspended) and the slot switches to the suspended
  placeholder + Run button. A suspended Dock item shows `data-status="suspended"` plus a
  static grey dot (`[data-testid="miniapp-tab-suspended-dot"]`) at the icon's lower-left.
  Because the bottom Dock replaces the top tab strip, the former per-tab suspend button now
  lives on each Dock item (hover/focus/touch visible, same testid `miniapp-tab-suspend`),
  alongside the header button, so every suspend entry remains reachable in Dock mode.
  Default routing/focus fallback
  (`currentMirrorInstance`, `setActiveMiniAppSession`, `pickFallbackFocused`,
  `resolveTargetInstanceId`) excludes `suspended` instances, and the AI system prompt marks
  suspended instances as non-operable (use `miniapp_resume` first).
- **Session status dot** (`SessionItem`, single dot at the row lead):
  `default` brand blue (blue in the Running section); `streaming` breathing blue while
  the AI is streaming (disabled under `prefers-reduced-motion: reduce`);
  `unread` green (a background/non-active session finished a reply; cleared on select);
  `error` red (the reply settled with `status === 'error'` / AI-API failure, or a local
  session load error); `waiting-input` orange (set via `session_request_user_input` /
  `setSessionWaitingInput`, cleared by the next message/reply start). Priority:
  `error > waiting-input > streaming > unread > default` (`sessionStatus.ts`). Ordinary
  list rows only show a dot when the state is non-default; Running-section rows always
  show one.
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
  `miniapp_create {html, name?, description?, icon?}`, `miniapp_update {id, name?, description?, html?, icon?}`
  (metadata and/or source; source re-validated + re-injected, id kept; `icon` validated and
  saved with a rendered PNG), `miniapp_set_icon {id, icon}` (validates `MiniAppIcon`: layers
  ≤16, path ≤16KB, valid colors/glass, renders the 256 PNG cache (+ 128 thumb) and stores it;
  returns `{ok,id,icon,pngBytes}`), `miniapp_generate_icon {id, base:{kind:'kubai',name}|
  {kind:'path',d,viewBox?}|{kind:'svg',text}, palette?, glass?}` (loads a kubai line icon path
  from the index, builds background gradient + glyph + glass, renders and stores the PNG;
  unknown kubai name / invalid spec → `E_VALIDATION`, missing record → `MINIAPP_NOT_FOUND`),
  `miniapp_set_icon`/`miniapp_generate_icon` call `syncInstanceRecord` so running instances'
  header/Dock icons update immediately; `miniapp_get` (and create/update/set_icon/generate_icon
  responses) return a lightweight `icon` summary only — **no `png` and no `thumb` base64** —
  with `layers[]` budgeted by UTF-8 bytes (path `d` total ≤2400 bytes, each layer `id` ≤24
  bytes + `idLength`, path truncation adds `dLength`/`dHash`, `hasPng`/`hasThumb` booleans);
  the whole summary is capped at 6000 bytes (further lowered dynamically for `miniapp_get` to
  the remaining `8192 − wrapper − measured other fields` budget) and degrades in stages
  (shrinking `d` budget, then omitting decorations, marked `compressed:true`), so even a
  16-layer × 64-CJK-char-id × full-field icon stays <8KB parseable JSON. `actions` in
  `miniapp_get` / `miniapp_list` items / `miniapp_read_metadata` are byte-budgeted (3600 B):
  whole actions are kept while they fit, otherwise the list is trimmed and the result adds
  `actionCount` (always the true full count) + `actionsOmitted:true` (a single list item that
  alone exceeds the list budget is reduced the same way, then `description` dropped if still
  needed). `miniapp_list` returns light items (no `layers`: `icon` is
  `{hasIcon, iconHash, layerCount, hasPng, hasThumb}` with real png/thumb existence from
  storage meta), supports `limit` (default/max 50) + `offset`, trims by byte budget and
  returns `total/limit/offset` plus `nextOffset`/`hasMore` only when more pages remain, so 50
  icon-bearing records stay <8KB parseable (storage meta strips `png`/`thumb` but keeps
  `hasPng`/`hasThumb`); `miniapp_delete {id}`
  (stops running instances first), `miniapp_run {id, sessionId?}` (defaults to the active
  session; when there is no active session a new session — titled with the app name — is
  created and becomes active), `miniapp_stop {appId?, instanceId?, sessionId?}`,
  `miniapp_list_running {sessionId?}` (includes `suspended` instances with their status),
  `miniapp_suspend {instanceId}` (returns `{ok:true, instanceId, screenshot:boolean}`;
  screenshot failure still suspends with `screenshot:false`; unknown instanceId →
  `MINIAPP_INSTANCE_NOT_FOUND`), `miniapp_resume {instanceId}` (returns `{ok:true,
  instanceId, status}` where status is the reloaded `loading` state; unknown instanceId →
  `MINIAPP_INSTANCE_NOT_FOUND`). Stable codes: `E_VALIDATION` (missing/invalid args,
  empty html), HTML validation codes from the injector (`EMPTY_FILE`, `NOT_HTML`,
  `FILE_TOO_LARGE`, `EXTERNAL_RESOURCE`, `UNSAFE_RESOURCE`), `MINIAPP_NOT_FOUND`,
  `MINIAPP_LIMIT_REACHED`, `SESSION_NOT_FOUND` (explicit `sessionId` must exist).
  Deleting a chat session stops all mini-apps running in it and clears its
  background-running marker. Editing metadata/source (`miniapp_update` or the panel)
  refreshes all running instances of that app (`syncInstanceRecord`).
  `miniapp_create`/`miniapp_update` descriptions state the phone-like viewport
  requirement (portrait/mobile-friendly; desktop ~480px side panel) and `FDE2E_HOST.env`.
- Source read/edit tools (all keep `id`, re-validate + re-inject, sync running instances
  with `syncInstanceRecord`, never corrupt the record on failure, and return the
  post-write lint diagnostics):
  - `miniapp_read_metadata {id}` → `{id,name,description?,htmlBytes,lineCount,originalHash,
    injectedHash,actions,title,updatedAt?,lint}` (no HTML body; full-file lint summary).
  - `miniapp_read_lines {id, start, end}` (1-based inclusive; `start>=1`, `end>=start`;
    `end` past EOF clamps with `clamped:true`; `start` past EOF / `end<start` / non-integer
    → `E_VALIDATION`; ≤400 lines / 64KB per call) → `{id,totalLines,start,end,lines:[{line,text}],
    text,clamped?,lint}`. `lint` only includes diagnostics whose start line falls in
    `[start,end]` (offset/line 1-based from the lint runtime).
  - `miniapp_replace {id, old?, new?, all?, occurrence?, startLine?, endLine?, range?}`:
    exact text replace (first occurrence by default; `all:true` all; missing `old` →
    `NOT_FOUND` advising `miniapp_read_lines`) or line-range replace (1-based inclusive
    `startLine..endLine` or `range:{start,end}`; `endLine` past EOF → `E_VALIDATION`) →
    `{ok,id,replaced,totalLines,lint}`.
  - `miniapp_insert {id, startLine, content, position?:"before"|"after"}` (default
    `after`; `1..lineCount+1`, `lineCount+1` appends at end) → `{ok,id,insertedAt,position,totalLines,lint}`.
  - `miniapp_append {id, content}` (before the last `</body>` when present, else at EOF;
    runtime injection stays idempotent) → `{ok,id,appendedTo:"body-end"|"file-end",totalLines,lint}`.
- Screenshot tool: `miniapp_screenshot {instanceId?, appId?, id?, sessionId?, selector?}`
  captures the target instance inside its iframe with the bundled SnapDOM
  (`@zumer/snapdom` 3.12.0, inlined as a string asset `src/assets/snapdom-inline.ts` and
  executed in the iframe) and returns `{ok,instanceId,width,height,bytes}` plus an image
  content block. The host posts `fde2e:miniapp:screenshot {requestId, selector?, source}`
  to the iframe, the runtime renders `documentElement` (or `selector`) to a PNG dataURL
  and replies `fde2e:miniapp:screenshot-result {requestId, ok, dataUrl?, width?, height?,
  bytes?, error?}` (separate 6MB message cap — regular bridge messages stay 64KB).
  Codes: `HTML_APP_UNAVAILABLE`, `INVALID_SELECTOR`, `TARGET_NOT_FOUND`,
  `SNAPDOM_UNAVAILABLE`, `SCREENSHOT_FAILED`, `SCREENSHOT_TOO_LARGE`, `HTML_APP_TIMEOUT`,
  `HTML_APP_STALE`.
- **Screenshotting a hidden instance** (Owner 2026-12-31): when the target instance is not
  currently rendered through a visible slot (holder `display:none`, panel closed, another
  session active, mobile "back to chat", or the slot is not in the DOM), its iframe has zero
  layout size and the SnapDOM capture could be blank/0×0. `requestMiniAppScreenshot` therefore
  calls `frameHost.beginInstanceTempShow(instanceId)` before posting
  `fde2e:miniapp:screenshot`: it temporarily renders the holder inside the permanent fixed
  layer at viewport `(0,0)` using — in priority order — the instance's last shown slot size
  (`lastShownRect`), its last reported `env` size, or the default phone-portrait viewport
  `390×844` (`SCREENSHOT_DEFAULT_VIEWPORT`), with `opacity:0.01` + `pointer-events:none` to
  suppress flicker/input interception, and waits two animation frames (`waitForTempShowPaint`)
  so layout/paint settles before the capture message is posted. `restore()` runs in `finally`
  after success, failure or timeout and returns the holder to `display:none` (the layer hides
  again when nothing else is visible) without touching slot bindings or the iframe DOM node.
  An instance that is already visible through a slot is left completely untouched
  (`temp.show` active=false). Temp-show is ref-counted (`temp.show.count`) so concurrent
  screenshots restore only on the last release. `getFrameHostSnapshot()` exposes
  `tempVisible`/`tempShowCount`. The transient holder is only visible for the duration of the
  capture (typically a few hundred ms) at the top-left of the viewport with near-zero opacity;
  the snapshot restores the exact prior inline style.
- **HTML-in-Canvas (evaluation only, not integrated)**: Chrome 157+ (Chromium 159 on this
  machine) ships `HTML-in-Canvas` enabled by default: `<canvas content="drawable">` with
  `drawable` children and `CanvasRenderingContext2D.drawElementImage(element, x, y)`, plus
  WebGL `texElementSubImage2D` / WebGPU `drawElementImageToTexture`. It preserves live DOM
  (CSS, fonts, form state) into a canvas bitmap without SVG `foreignObject` cloning. Firefox
  has not implemented it and Safari/WebKit only has a positive standards position / early
  work, so it cannot replace SnapDOM for this cross-browser product. The bundled
  `@zumer/snapdom` 3.12.0 already **auto-detects** `drawElementImage` (`detectDrawApi`/
  `tryCanvasEngine`) and uses it when available for raster `toBlob`/`toPng` calls, falling
  back to the SVG `foreignObject` engine otherwise. Its automatic native path is narrow:
  it requires `__raster` (`toBlob`/`toPng` raster calls), no explicit `engine`, no render
  plugins/local fonts, and an **embedded font-CSS payload length of at least `1e6` characters**
  (`fw(): e.length < cw`), plus `tryCanvasEngine` itself refuses `documentElement`/`body`
  roots, transformed/zoomed ancestors, clip mode, scroll offsets and explicit width/height
  options. The host captures `documentElement` with no giant font CSS, so production
  screenshots stay on the SVG engine. (The `1e6` gate is the font payload, not an element
  area threshold.)
  Recommendation: keep the SVG/SnapDOM path as the baseline (it works in all target browsers and
  inside the sandboxed iframe), do not opt into `engine:'html-in-canvas'` until the candidate is
  a non-root drawable element and cross-browser support widens; revisit with an explicit
  capability probe (`'drawElementImage' in ctx`) if a future capture target needs the native
  engine.
- Automatic lint diagnostics: `miniapp_read_metadata`, `miniapp_read_lines`,
  `miniapp_replace`/`insert`/`append`, `miniapp_create` and `miniapp_update` all return
  `lint: {available, count, bySeverity:{error,warning,info}, diagnostics: LintDiagnostic[]
  (first 20, compacted), truncated?}`. `LintDiagnostic` follows the shared protocol
  (`source:'html'|'javascript'|'css'`, `ruleId`, `severity:'error'|'warning'|'info'`,
  `message`, `location:{start:{line,column,offset},end?}`, optional `suggestion`/`fix`).
  No diagnostics → `{available:true,count:0,bySeverity:{error:0,warning:0,info:0},diagnostics:[]}`.
  The adapter (`src/services/miniapp/lintBridge.ts`) dynamically imports
  `src/lint/index.ts`'s `lintHTML(html)` once the lint-runtime branch is merged; when the
  runner is missing, throws, or returns `{error}`, it reports `{available:false, error?,
  diagnostics:[]}` (with `error` preserved) and never fabricates diagnostics nor
  pretends a clean result. `setLintRunner(fn)` injects a runner for probes/tests. Tool results stay
  clamped to 8KB; diagnostics are truncated to the first 20 with `count` always intact.
- Session tools (Running section & cross-session): `session_list {backgroundOnly?}`,
  `session_send_message {sessionId, text, fromSessionId?}`,
  `session_stop {sessionId}`, `session_interrupt {sessionId}`
  (`{ok:true, sessionId, interrupted:true, messageId}` while streaming — aborts the reply and
  it settles as `stopped`; `{ok:true, sessionId, interrupted:false, resumable, messageId?}`
  when idle), `session_resume {sessionId, messageId?}` (default messageId = last visible
  assistant message on the current path; validates `canContinueReply` and calls
  `continueReply`; returns `{ok:true, sessionId, messageId, resumed:true}`; errors
  `SESSION_NOT_FOUND`, `SESSION_BUSY`, `SESSION_NOT_RESUMABLE`), `session_set_background {sessionId, background}`,
  `session_request_user_input {sessionId, prompt?, waiting?}` (sets/clears the
  `waiting-input` orange status dot; `prompt` <= 2000 chars, over-limit returns
  `E_VALIDATION`, stored prompt clamped to 2000; `waiting=false` clears; auto-cleared
  by the next message/reply start; in-memory only). Codes:
  `SESSION_BUSY`, `SESSION_NOT_FOUND`, `NOT_READY`, `SESSION_INJECT_FAILED`,
  `CROSS_SESSION_FAILED`, `E_VALIDATION`. `fromSessionId` defaults to the session
  running the current tool loop (`ctx.sessionId`, explicit execution context, not the
  user's active session) or `agent`.
- **Iframe security boundary (P0, security-first)**: an iframe is an untrusted page and
  may call only its own DOM/semantic tools:
  - Allowed: `html_*` (DOM tools) and `app_*` (only the semantic tools of the caller
    instance's own appId/actions).
  - Forbidden: all `trade_*` (including `trade_order_decrypt`,
    `trade_order_read_delivery`, `trade_create_product`, `trade_browse_products`), all
    `someevents_*` (including `query_sub`/`list`/`unsub`/`sub`), all `contacts_*`/`dm_*`,
    all `miniapp_*`, `session_*`, and any other custom/future tool. They return
    `{ error: 'FORBIDDEN' }` and never execute.
  - Cross-instance isolation: iframe `html_*`/`app_*` calls are routed by the caller's
    bound `instanceId`; calling another instance's `app_*` returns `FORBIDDEN`, and a
    missing/invalid caller instance returns `HTML_APP_UNAVAILABLE`.
  - `FDE2E_WEBMCP.listTools()` is filtered for the caller: only `html_*` plus the caller
    instance's own `app_*` tools are returned (e.g. an app with 7 DOM tools + 8 actions
    sees 15 tools); no trade/events/manager/session tools are shown.
  - The AI tool loop (`executeTool` without `iframe: true`) is not subject to this
    whitelist and continues to see all tools. Global registry: 21 `trade_*` + 5
    `someevents_*` + 18 `miniapp_*` (`list/get/create/update/delete/run/stop/list_running/
    suspend/resume` + `read_metadata/read_lines/replace/insert/append/screenshot`
    + `set_icon/generate_icon`) + 9
    `session_*` (incl. `session_request_user_input`, `session_interrupt`, `session_resume`)
    + 7 `html_*` + 8 `contacts_*` + 10 `dm_*` + 12 `comm` (`channel_create`, `channel_list`,
    `channel_publish`, `channel_subscribe`, `channel_unsubscribe`,
    `channel_set_allowlist`, `channel_recent`, `host_status`, `host_routes_list`,
    `host_route_set`, `host_route_delete`, `host_invoke`; `source:'comm'`) = **90 tools**
    with `html_*`, **83** without the `html_*` registrations (`trade-registry-probe` expects 83;
    `agent-runtime-probe` expects 90 including `html_*`, `contacts_*`, `dm_*` and `comm`).
    Zero-storage v1 removed the old trade
    key/event tools (`trade_register_key`/`trade_rotate_key`/`trade_subscribe`/
    `trade_query_subscriptions`/`trade_unsubscribe`/`trade_publish`).
  - `channel_*`/`host_*` are **account-scoped** local channel identity/listening state + subdomain routes:
    - `channel_create` (random ML-DSA-65 identity, KEK-wrapped at rest in IndexedDB `channels`,
      key `${accountId}|${channelId}`; requires unlocked trade password → `TRADE_LOCKED`; `label` ≤128).
      Records survive trade-password rotation (`rotateTradePassword` rewraps `wrappedSignSecretKey`).
    - `channel.settings` `allow` is a **listener public-key whitelist** (ML-DSA-65 base64url, ≤256 entries):
      when a receiver's local allow is non-empty, an ordinary inbound frame is accepted only if at least one
      of the receiver's own listener public keys (all contact pairing `ownSignPub` for the current account
      + the account's local channel `signPubKey`s) is in `allow`; empty/absent allow = unrestricted.
      Only the channel owner (frame `signPubKey` derives back to `channel`) may publish settings; settings
      frames bypass the allow filter. Inbound settings frames are checked after `(signPubKey, seq)` dedupe,
      require payload `ts` within ±5 minutes, and require strictly increasing `seq` per channel
      (`lastSettingsSeq`, persisted — replays are rejected even after reload). Allow/lastSettingsSeq are
      persisted for non-local subscribed channels too (per account) and restored before the first frame is
      evaluated after `hello.ok`/reload (fail-closed while loading).
    - Inbound `channel.frame` pipeline: verify (`rawPayload` bytes preferred; duplicate top-level keys use
      last occurrence, matching JSON.parse) → owner settings (dedupe/ts/seq) or listener allow → bounded
      `(signPubKey, seq)` dedupe (512/channel) → bounded recent (100/account) → listeners.
    - `hostRoutes` static routes are per-account (`${accountId}|<METHOD> <path>`); the fallback `/*` host
      dispatcher serves only `ctx.accountId`'s own routes (below `/goods/`, CORS `*`/`Vary: Origin`/
      `Cache-Control: no-store`, no cookies, 404 otherwise). Validation: path must start with `/`, ASCII safe
      charset `[A-Za-z0-9-._~/$]`, ≤256, no `..`/`?`/`#`/`//`/`%`/`\`/whitespace/control chars; reserved
      `/goods` and `/goods/...` prefixes rejected (`host_invoke` may still call builtin `/goods*`); method
      GET/POST/OPTIONS; status 100..599; custom headers must be valid names without CR/LF/control chars and
      cannot override reserved headers (`access-control-*`, `vary`, `cache-control`, `content-type`,
      `set-cookie`, CSP, X-Frame-Options, etc.); body JSON ≤64KB (strictly validated, not written on error).
      `host_invoke` self-tests a registered host handler locally without network, reusing the same path/
      method/header checks and ≤1MiB request body cap. `comm`-source tools are force-non-iframe-callable
      regardless of explicit `iframeCallable: true`.
    - Account switch/logout (`stopComm`/`startCommBridge` token change) clears runtime allow/dedupe/recent/
      subscriptions; same `chat-demo` DB records are isolated by `accountId` (old accountless records ignored).

### Cross-session inbox (`session:inbox`)

`someevents` is a **local event bus only** (zero-storage v1): no `/api/chat/events/*`
HTTP calls, no SSE stream, no server-side subscription persistence. Each signed-in
client keeps exactly one global in-memory subscription
`subid=session-inbox, from=session:inbox, topic=session:inbox`. Local product order
events (`product:<productId>:orders`) are published on the same local bus: `order.created`
(`data.type='order.created'`, status `pending_payment`) by the built-in `/goods/` host
handler when an order is written, and `order.paid` (`data.type='order.paid'`, with
`orderId`, `productId`, `productName`, `priceCents`, `buyer:{accountId,username}`,
`sellerAccountId`, `status:'paid'`, `paidAt`) only by the seller trade store after the
relayed `order.paid` passes source + points-ledger verification and the local seller order
transitions `pending_payment` → `paid` (duplicate or unverified frames publish nothing).
Only the internal `publishProductOrder` path may publish that topic (user/AI
`someevents_publish` still only allows `session:` topics). Routing of a published
`product:<id>:orders` frame (which still updates `lastEvent`/`lastError` and notifies
`subscribeEvents` listeners once): `order.created` is local-only (no session injection,
no miniapp delivery). For `order.paid`, each subscription of that topic is routed by its
`from`: `from=miniapp:<appId>` → `deliverMiniAppEvent` (delivered to the running mini-app
instances, never injects a session); `from=<chatSession.id>` → the session receives a
`role=user` message with `name=product:<id>:orders` and body
`[FROM product:<id>:orders]\n<data JSON>`, which triggers a normal AI reply turn (the
seller's AI can then call `trade_order_decrypt` / mini-app `app_*` / `trade_order_deliver`).
A busy or missing session is not injected; the error is recorded in
`useSomeEvents.lastError`. `session:inbox` frames are
routed locally through `routeCrossSessionMessage`. `session_send_message` publishes
`{ type: 'session.message', toSessionId, fromSessionId, text, messageId }` to
`session:inbox` and always falls back to local routing with the same payload; delivery is
deduplicated by `messageId` (including concurrent in-flight duplicates). The target
session (loaded on demand) receives a `role=user` message with
`name = session:<fromSessionId>` and body `[FROM session:<fromSessionId>]\n<text>`, which
triggers a normal AI reply. A busy target returns `SESSION_BUSY` without interrupting its
current turn. The global subscription also appears in the trade panel's Subscriptions tab
(`from=session:inbox`) and cannot be removed (`someevents_unsub` returns `FORBIDDEN` for
`session-inbox`).

## Message types (host ↔ iframe)

| Type | Direction | Payload |
| --- | --- | --- |
| `fde2e:miniapp:tool` | host → iframe | `{ requestId, tool, args }` |
| `fde2e:miniapp:result` | iframe → host | `{ requestId, ok, result?, error? }` |
| `fde2e:miniapp:ready` | iframe → host | runtime/app ready (host waits before first tool) |
| `fde2e:miniapp:semantic` | iframe → host | action/state changed |
| `fde2e:miniapp:notice` | iframe → host | `{ requestId, notice: { app?, instanceId?, name, description, shortDescription?, text?, command?, kind? }, options?: { run?, hidden? } }` (v3; host validates & renders card unless `hidden:true`; model sees `[FROM app:<appName>] <name>｜<description>` + `[实例] <instanceId>` + `[指令] <command>`) |
| `fde2e:miniapp:notice-result` | host → iframe | `{ requestId, ok, result?: { sessionId, toolsCalled }, error? }` (`FDE2E_HOST.notify` resolves/rejects) |
| `fde2e:miniapp:identity` | host → iframe | `{ instanceId }` (running-instance UUID; runtime sets `FDE2E_HOST.instanceId`) |
| `fde2e:miniapp:host-call` | iframe → host | `{ requestId, name: "chat", args: { prompt, system?, maxTokens? } }` (runs in the active chat session) |
| `fde2e:miniapp:host-result` | host → iframe | `{ requestId, ok, result?: { text }, error? }` |
| `fde2e:miniapp:push-chat` | iframe → host | `{ text, options?: { system? } }` |
| `fde2e:miniapp:env` | iframe → host / host → iframe | `{ env: { width, height, orientation, device }, seq? }` (updates + device/container hint) |
| `fde2e:miniapp:screenshot` | host → iframe | `{ requestId, selector?, source }` (SnapDOM IIFE source for the iframe) |
| `fde2e:miniapp:screenshot-result` | iframe → host | `{ requestId, ok, dataUrl?, width?, height?, bytes?, error? }` (≤6MB) |

Limits: tool args ≤ 32 KB, tool result ≤ 8 KB, tool timeout 6 s
(`html_wait` 12 s), bridge message ≤ 64 KB, `pushChat` text ≤ 4 KB,
host-call prompt ≤ 16 KB, system ≤ 4 KB, maxTokens 1..1024, host-call timeout 60 s, notice text/command ≤ 2 KB,
at most 2 concurrent host-call requests per app; up to 4 running mini-apps per session
(64 KB result cap for `FDE2E_WEBMCP.call`; screenshot result up to 6 MB on its own
message type). `miniapp_read_lines` caps at 400 lines / 64 KB per call; edits cap
`new`/`content` at 1 MB; `miniapp_replace` range mode caps 2000 lines. Notice v2 payload limits:
`name` required non-empty ≤ 120 bytes, `description` required non-empty ≤ 2048 bytes,
`shortDescription` optional ≤ 240 bytes, `text` optional ≤ 2048 bytes (derived =
`shortDescription || text || description`), `command` ≤ 2048 bytes, `app` / `instanceId` ≤ 64 bytes,
`kind` ∈ `info|move|result|hint|error`; `options.run` / `options.hidden` optional strict booleans
(non-boolean → `CHAT_FAILED`; `hidden` defaults false); invalid notices (including legacy
`title`/`text`-only shapes) are dropped and answered with `{ ok: false, error: 'CHAT_FAILED' }`
(never written to the session); timeout 60 s; at most 4 in-flight notices per iframe
(`RATE_LIMITED`), and notices from the same instance are queued/serialized so two turns never
race on one session.

## Structured notices (`fde2e:miniapp:notice`, protocol v3 / runtime v7)

1. `FDE2E_HOST.notify(notice, options?)` validates the payload (runtime + host both
   validate `parseNoticeMessage`: requestId syntax, `name`/`description` required non-empty and
   byte caps, optional `shortDescription`/`text`/`command`/`app`/`instanceId`, kind enum,
   `options.run` / `options.hidden` strict booleans, message ≤ 64 KB; derives
   `text = shortDescription || text || description`) and sends `fde2e:miniapp:notice` with
   `options: { run, hidden }`. The host normalizes `app` to the calling instance's `appId`,
   stores `appName = record.name`, and binds `instanceId` to the calling instance's UUID
   (ignoring any other value from the page). Alpha zero-compat: the old `{title, text}` notice
   shape is rejected.
2. The host appends a `role:'user'` message to the instance's owner session (not the
   global active session, when they differ) with:
   - `content`: `[FROM app:<appName>] <name>｜<description 或 text>` + `\n[实例] <instanceId>`
     (when present) + `\n[指令] <command>` (when `command` is present) — this is the model
     projection (`toRequestMessages`/`toUserParam`; historical notices with only `title`/`text`
     are projected with those as name/description);
   - `name`: `app:<appName>` (compatible with existing event-tag/source semantics);
   - `notice`: `{ app, appName, instanceId?, name, description, shortDescription?, text, command?, kind, hidden? }`
     — persisted in the session JSON in IndexedDB with no schema migration; `hidden: true` is
     written only for hidden notices (protocol v3; absent otherwise). When a hidden notice
     creates a new session, its fallback title uses `appName` (not the model-facing name).
3. Model turn (`options.run !== false`): the host runs the normal streaming reply
   pipeline (`streamReply` with tool loop) in that instance's session. `buildTools`
   and `miniAppSystemContext` are resolved per session: that session's running
   instances contribute their `app_<token>_<action>` semantic tools (including
   `analyze` / `move`, with an optional `instanceId` input property) and `html_*` (also with
   optional `instanceId`); sessions without instances get neither. Tool execution routes
   `app_*`/`html_*` by explicit `args.instanceId` when given (strict, unknown UUID →
   `TARGET_NOT_FOUND`), else by `ctx.sessionId` → the session's instance (so background
   sessions work, not only the active one). `toolsCalled` in `notice-result` is the count of
   `tool_use` blocks in the settled assistant reply. A busy session returns `CHAT_BUSY` without
   appending; gateway errors map as host-call (`HOST_TIMEOUT/API_KEY_FAILED/INSUFFICIENT_POINTS/
   RATE_LIMITED/CHAT_FAILED/HOST_UNAVAILABLE`). `options.run=false` appends and persists the
   card only and resolves `{ ok: true, toolsCalled: 0 }` immediately. `options.hidden=true`
   behaves identically for session write / model turn / projection (the notice still enters
   model context and triggers the turn per `run`) — it only changes UI rendering: the chat
   message list (`MessageList`) filters out user messages with `notice?.hidden === true`
   (model context / branch visibility logic is unchanged), so hidden notices never show a card
   and never take card-focus clicks. If the gateway is not configured, the card is still
   written and the result is `{ ok: false, error: 'HOST_UNAVAILABLE' }`.
   Stopping the instance aborts any pending notice turn and replies `HTML_APP_STALE` (including
   late messages from the stale iframe).
4. UI: hidden notices (`notice.hidden === true`) are filtered out by `MessageList` before
   rendering (and `MiniAppNoticeCard` defensively returns null for `notice.hidden`), so only
   visible notices reach the card. `UserMessage` renders `message.notice` as `MiniAppNoticeCard`
   (`data-testid="miniapp-notice-card"`, `data-kind`, `data-app`, `data-app-name`,
   `data-notice-name`, `data-instance-id`, `data-clickable`): header = app icon + app name
   (small) + event `name` (bold; the event name is hidden when it equals the app name so the
   header never repeats the same label twice) + kind icon; main text line displays
   `shortDescription || text || description` (`miniapp-notice-short`, also mirrored in the
   legacy `miniapp-notice-text` testid) and is an accordion toggle (`miniapp-notice-toggle`
   with `aria-expanded`) that expands/collapses the full `description`
   (`miniapp-notice-description`, only rendered when expanded) using a chevron icon; clicking
   the toggle calls `stopPropagation` so it does not focus the instance. Clicking the whole
   card (or Enter/Space on it) focuses the still-running instance and opens the panel,
   resolving by `notice.instanceId` UUID first and falling back to `appId` within the session
   for legacy records; when no matching instance runs, `data-clickable=0` and the card is
   inert. `notice.command` is never rendered. The legacy `事件 · <name>` tag is suppressed
   for notice messages because the card header carries the source.
5. Model projection guard (`reply.ts`): a notice message with empty `content` is
   assembled from the v2 notice fields (`[FROM app:<appName>] <name>｜<description>` +
   `[实例]` + `[指令]`) instead of being dropped; legacy records fall back to `title`/`text`.
6. i18n keys: `miniAppNoticeAriaLabel`, `miniAppNoticeAriaLabelWithName`,
   `miniAppNoticeExpand`, `miniAppNoticeCollapse` (zh/en synced).

## Host shell: iframe keepalive, mobile shell, DPR compensation

- **Permanent iframe keepalive** (`src/services/miniapp/frameHost.ts`): each running
  instance's `<iframe>` is created once when the
  instance starts and held permanently in a module-level fixed layer
  `#fde2e-miniapp-frame-layer` (`position:fixed; inset:0; z-index:35; pointer-events:none`).
  The panel renders only a slot (`[data-testid="miniapp-instance"]`); `attachMiniAppSlot`
  registers the slot element and the layer positions the holder over the slot's
  `getBoundingClientRect()` (the iframe node is **never moved between parents**, since
  re-parenting an iframe reloads it in Chromium/WebKit — and `moveBefore` is
  Chromium-only). Hiding (panel close, switching session, toggling the list view, mobile
  "back to chat", switching tabs) sets the layer/holder to `display:none`; the same DOM
  node, `contentWindow` and JS state survive and the page is **not reloaded**. Temporary
  screenshot display (`beginInstanceTempShow` → `restore`, see the screenshot section) briefly
  re-positions a hidden holder inside the same layer so the iframe gets real layout size, then
  restores the hidden inline style. Only
  `stopMiniAppInstance`/`removeInstanceFrame` removes the node; source edits
  (`syncInstanceRecord` → `syncInstanceFrameRecord`) reload the document (bootstrap mount)
  only when `injectedHtml` changed.
- **Document loading (Chromium 159/160 OOPIF DPR regression workaround)**:
  Under device emulation with an emulated DPR that differs from the host display's DSF,
  Chromium 159/160 scales a sandboxed out-of-process iframe (`sandbox="allow-scripts"`,
  opaque origin, whether `srcdoc` or cross-site URL) to `element/dpr` and clips its paint
  to about `1.3 × top-level viewport width` device px ([crbug 590532657](https://issues.chromium.org/issues/590532657),
  [crbug 597046414](https://issues.chromium.org/issues/597046414)). `frameHost.ts` therefore
  does **not** load user HTML into a sandboxed `srcdoc` directly: it loads a tiny in-repo
  `data:text/html;charset=utf-8,<bootstrap>` page with `sandbox="allow-scripts allow-same-origin"`
  (a `data:` document is still an opaque origin — it cannot read the parent, localStorage,
  cookies or IndexedDB, and `window.open` is blocked). The bootstrap posts
  `fde2e:frame-host:boot {token}`; the host downgrades the iframe to `sandbox="allow-scripts"`
  and posts `fde2e:frame-host:mount {token, html}`; the bootstrap writes the user HTML with
  `document.open()/write()/close()` and posts `fde2e:frame-host:mount-error` on failure.
  Because the document is in-process, its viewport equals the iframe element CSS size and
  the full width paints — no clipping at DPR 1.5/2/3 on mobile or desktop (verified: 390×844
  DPR 1.5 → iframe 390×747, `innerWidth=390`, `scrollWidth=390`; 1440×900 DPR 2 → iframe
  479×751, `innerWidth=479`). The user's scripts only ever run after the sandbox is
  downgraded to `allow-scripts` (self-navigation to the host origin is blocked; isolation is
  checked before the first user script line executes). Boot/mount tokens filter stale
  messages from previous documents; `getFrameHostSnapshot` reports `dataMode`, `mountIssued`
  and `sandbox`. If the bootstrap never boots within `FRAME_BOOTSTRAP_TIMEOUT_MS` (1.5 s,
  e.g. a deployment CSP with `frame-src` not allowing `data:`) or reports a mount error,
  the host falls back to `srcdoc` + the DPR compensation below.
- **Reload window / document readiness** (`frameHost.ts` lifecycle state machine +
  `host.waitForInstanceReady`): replacing the document (bootstrap reload) destroys the old document's message
  listener; until the new document's runtime re-registers, `postMessage` would be lost
  and `html_*`/`app_*`/`miniapp_screenshot` calls would hit their response timeout
  (`HTML_APP_TIMEOUT`). `syncInstanceFrameRecord` therefore bumps a per-entry
  `generation` and marks `ready=false`; the new document becomes interactive only after
  its iframe `load` event **and** a `fde2e:miniapp:ready` message from the same document
  (`load`+`ready`; if a page has no runtime, a 1.5 s post-load settle fallback unlocks).
  Each runtime execution generates a unique `DOC_ID` (`window.__FDE2E_DOC_ID__`) carried
  in `ready`/`semantic` announcements as `docId`; `knownDocIds`/`lastDocId` make the host
  drop a stale `ready` from the old document (arriving before the new `load` or with an
  old `docId`). `host.waitForInstanceReady(instanceId, timeout)` resolves (or rejects
  `HTML_APP_STALE` after timeout / `HTML_APP_UNAVAILABLE` when stopped) and is awaited
  **before** `postMessage` in `requestMiniAppTool` (`html_*`/`app_*`), `requestMiniAppScreenshot`
  and the WebMCP/app-tool paths; the tool response timeout starts only after the message
  is actually posted. Edit tools (`miniapp_replace`/`insert`/`append`/`update`/`create`)
  also `await waitForAppInstancesReady(appId)` before returning, so the next immediate
  tool call never lands in the reload window. Instances with no frameHost entry (Node
  probes / no DOM) are treated as ready and never block; an already-ready instance takes
  the synchronous postMessage path unchanged. `getFrameHostSnapshot` reports per-entry
  `generation`, `loadedGeneration`, `ready`, `earlyReady`, `docId`.
- **Mobile shell** (`MiniAppPanel.tsx`): on <768px the panel is a fixed full-viewport page
  (`position:fixed; height:var(--app-viewport-height,100dvh)`), header has
  `miniapp-back-to-chat` (closes the panel without stopping instances → iframe stays in
  the stash layer) and `miniapp-panel-session-switch` (opens a body-portaled session
  picker `miniapp-session-picker` with `miniapp-session-picker-item` / `…-all` entries;
  picking a session calls `selectSession`). Desktop keeps the right-side drawer with
  `miniapp-panel-close` (`miniapp-reload`, `miniapp-toggle-list`, `miniapp-open-list` tab
  entry stay available on both). New i18n keys: `miniAppBackToChat`,
  `miniAppSessionSwitch`, `miniAppSessionListTitle`, `miniAppSessionListEmpty`,
  `miniAppStashHint`, `toolStepScreenshotAlt`, `miniAppShotSize` (zh/en synced).
- **DPR/container compensation (fallback only)**: when the `data:` bootstrap is blocked
  (CSP) and the host falls back to direct `srcdoc`, Chromium's sandboxed OOPIF under
  device emulation/DPR≠1 renders the child viewport scaled by `1/dpr` (a 390×695 iframe
  reports `innerWidth=260`). The runtime posts its `{width,height}` env; `frameHost.observeScale`
  locks `scale = env/rect` on first show and `frameCompFor` returns `comp = 1/scale`; the
  iframe's CSS size is enlarged by `comp` (`comp<1` — child viewport larger than the element —
  additionally uses `transform: scale(1/comp)`). On the normal `data:` path the child viewport
  already equals the slot, so `compW = compH = 1` and `iframe.getBoundingClientRect()` equals
  the slot rect exactly. (Note: on the fallback path Chromium 159/160 still clips paint at
  `min(emulatedDSF, 1.3) × viewport`; the bootstrap path avoids that entirely.)
- **Tool-result images**: `miniapp_screenshot` returns `withToolImages(..., [{mediaType,
  dataBase64}])`; `executeTool` exposes `outcome.images`; the store records
  `resultImages` on the `tool_use` block and builds `tool_result` content as
  `[{type:'text',text},{type:'image',source:{type:'base64',media_type,data}}]` (Anthropic
  tool_result image content). `reply.ts#toolResultContent` replays them in history;
  `context.ts` budgets images as a fixed 1600 tokens (not base64 length), and
  `ReplyArea.ToolStepRow` shows thumbnail(s) (`tool-step-images`/`tool-step-image`, alt
  text) rather than base64. The `document.modelContext` shim also exposes `images` as
  dataURLs for the debug panel.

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

## Contacts and E2EE messaging (chat-contacts-e2ee-messaging)

Post-quantum end-to-end messaging and contacts live in `src/services/e2ee/` and
`src/services/dm/`; no message body or contact relationship is stored on the server.

### E2EE v2 primitives (`src/services/e2ee/`)

- Algorithm suite: **ML-KEM-768** (KEM) + **ML-DSA-65** (signatures) + **SHA3-256** +
  **HKDF-SHA3-256** + **AES-256-GCM** (`@noble/post-quantum` 0.8.1 / `@noble/hashes`
  2.5.1; P-256 and `@noble/curves` removed — zero compatibility).
- Per-contact pairing keys (zero-storage v1): each handshake generates a **fresh random**
  ML-KEM-768 + ML-DSA-65 key pair (`generateKeyPair`, not password-derived); the local
  private key is wrapped with a KEK derived from the local trade password
  (`PBKDF2-HMAC-SHA256(password, "fde2e-local-vault-v1:" + accountId, 600000, 32)`,
  AES-256-GCM) and stored in IndexedDB `fde2e-dm:<ownerAccountId>.contacts`
  (`wrappedKemSecretKey`/`wrappedSignSecretKey`); deleting a contact deletes the key and
  re-adding generates a new pair. `keyFingerprint = base64url(sha3_256(kemPub || signPub)[:16])`.
- Trade password: local confirmation only (`PBKDF2-HMAC-SHA256` verifier stored in the
  Hive account attribute `/api/me/attributes/trade_password`, `{v:1,alg,iterations,salt,hash}`;
  the client keeps it in memory, never in localStorage; no server-side signing and no
  plaintext password/KEK upload).
- Envelope (all base64url, no padding): `{v, alg:"MLKEM768-HKDF-SHA3-AES256GCM",
  kemCt:<1088B>, iv:<12B>, ct:<GCM ct+tag>}`; `salt = kemCt || recipientKemPub`;
  `kek = HKDF-SHA3-256(sharedSecret, salt, info, 32)`; AES-GCM AAD = `info`.
  Purpose `trade`: `v=2`, info `fde2e-trade-envelope-v2`, JSON ≤64KB.
  Purpose `dm`: `v=1`, info `fde2e-dm-v1`, JSON ≤5.5MB (fits a ≤4MB miniapp HTML).
- Signatures: ML-DSA-65 deterministic 3309B (`extraEntropy:false`), canonical strings
  `fde2e-contact-hello-v1\n<fromAccountId>\n<toAccountId>\n<nonce>\n<kemPub>\n<signPub>`
  and `fde2e-contact-accept-v1\n<toAccountId>\n<fromAccountId>\n<nonce>\n<kemPub>\n<signPub>`
  plus DM log chain `fde2e-dm-log-v1`; old trade confirm/rotate canonical strings removed.
- Vault session (`src/services/e2ee/vaultSession.ts`): unlocked KEK lives in memory only;
  trade store sets/clears it on unlock/lock/account switch/logout.

### Message log hash chain

Each message is anchored by a signed `anchor` record (`seq=0`, `prevHash=""`), followed
by appended records `sent` / `read` / `edit` / `delete` / `recall`. Canonical string:
`fde2e-dm-log-v1\n<messageId>\n<seq>\n<type>\n<payloadHash>\n<prevHash>` where
`payloadHash = base64url(sha3_256(utf8(stableJson(payload))))`, signature = ML-DSA-65
of that string, `hash = base64url(sha3_256(utf8(canonical + "\n" + signature)))`.
`verifyLogChain` rejects gaps/reordering, wrong `prevHash`/`payloadHash`/`hash`,
unknown signers and bad signatures; receiver applies state only after verification.

### DM service (`src/services/dm/`)

- IndexedDB `fde2e-dm:<ownerAccountId>` (v1, per signed-in account) stores: `contacts` (key accountId), `threads` (key
  accountId; lastMessageAt/lastPreview/unread), `messages` (key id; index threadId/
  createdAt; state sending/sent/read/failed/deleted/recalled), `logs` (key
  `messageId:seq`; records + `delivered`), `inbox` (relay frames received while locked).
- Frames (client-defined, opaque to Hive): `{v:1, type:'dm.message'|'dm.ack'|'dm.read'|
  'dm.edit'|'dm.delete'|'dm.recall', messageId, fromAccountId, toAccountId, createdAt?,
  envelope?, log?}`. `dm.message` carries a `dm` envelope plus the anchor `log`.
  Payloads: `{kind:'text', text}` or `{kind:'miniapp', name, description, html}`
  (`html` ≤4MB; invalid HTML is rejected on receive: state `failed`,
  `failedReason:'INVALID_MINIAPP'`, no body stored; valid miniapps are validated,
  injected and imported into the local `fde2e-miniapp` library).
- Transport (`src/services/comm/`): single WebSocket `GET /api/chat/ws` (`__COMM_ORIGIN__`
  → ws/wss), first frame `{type:'hello', token}` (chat Bearer), automatic reconnect with
  exponential backoff, reqId routing, `relay` / `channel.publish` / `channel.subscribe` /
  `host.register` + `host.request` dispatch. Old `/api/chat/message-keys*`,
  `/api/chat/dm/relay`, `/api/chat/dm/online` HTTP endpoints are deleted.
- Relay semantics: `sendRelay(toAccountId, frame)` resolves with
  `{delivered,online,reason?}`; offline/dropped marks the message `failed`
  (`failedReason` `OFFLINE`/`DROPPED`) and keeps it locally; `retryMessage` resends the
  same messageId/anchor plus undelivered follow-up logs. Online sends stay `sending` until
  `dm.ack` (8s → `failed`/`NO_ACK`). `markThreadRead` appends `read` logs to inbound
  messages and relays `dm.read`.
- Contacts & identity QR (WeChat-style): QR/name card carries only the account link
  `<origin>/#/add?u=<username>` (no public key). `addContact` resolves username via
  `/api/chat/users?q=`, generates a fresh random key pair, relays signed
  `contact.hello`; peer accepts online with `contact.accept` (`kemCt` confirmation +
  signed) or `contact.reject`; both sides compute
  `SAS = base64url(sha3_256(A.kemPub || B.kemPub || nonce)[:4])`; offline →
  `E_CONNECT_OFFLINE` (「对方不在线，通道建立失败」). Private keys are KEK-wrapped into
  local contacts; removeContact deletes them. `getOwnContactCard()` returns
  `{accountId, username, link, payload, registered}` (account link only).
- Locked inbox: while the keyring is locked, incoming frames are stored in `inbox`
  (deduped) and processed by `processPendingInbox()` when the keyring unlocks
  (automatically subscribed). `useDmStore` exposes
  `{contacts, threads, messages, activeContactId, loading, lastError, inboxCount,
  version}` for the UI.

### WebMCP tools (`contacts_*` / `dm_*`)

Sources `'contacts'` and `'dm'` are AI/host callable only; iframe calls are FORBIDDEN
(whitelist stays html_ + own app_ only; `getToolSummaries({forIframe})` hides them).
Tools: `contacts_list`, `contacts_get`, `contacts_add`, `contacts_remove`,
`contacts_my_card`, `contacts_pending`, `contacts_accept`, `contacts_reject`,
`dm_list_threads`, `dm_get_messages`, `dm_send_message`, `dm_send_miniapp`,
`dm_mark_read`, `dm_edit_message`, `dm_delete_message`, `dm_recall_message`,
`dm_retry_message`, `dm_get_status`. Results are JSON strings clamped to 8KB by the
registry and never include secrets or passwords.

## Zero-storage points, local trade, host gateway (zero-storage-comm)

- Points API (`src/services/trade/api.ts`, chat Bearer): `GET /api/chat/points/me`,
  `/api/chat/points/transfers`, `POST /api/chat/points/transfers/{id}/confirm|cancel`,
  `GET /api/chat/points/intents`, `GET /api/chat/points/ledger`, `GET /api/chat/users?q=`.
  Old `/api/chat/trade/*`, `/api/chat/events/*`, `/api/chat/message-keys*`,
  `/api/chat/dm/*` deleted (Alpha zero compatibility).
- Local products/orders (`chat-demo` IndexedDB v12, `src/services/chat/schema.ts`,
  `src/services/trade/tradeDb.ts`): stores `products`, `orders`, `deliveries`,
  `goodsKeys`. Product `{id,name,description,priceCents,inputSchema,status,createdAt,
  updatedAt,kemPub}`; mall key is a random ML-KEM-768 pair wrapped by the trade-password
  KEK (`goodsKeys`); order records carry `role`, `buyerKemPub`, `buyerInputCipher`,
  `wrappedBuyerKemSecretKey`, `deliveryCipher`.
- Seller subdomain host gateway (`src/services/trade/hostGateway.ts`, `USER_HOST_TEMPLATE`
  → `__USER_HOST_TEMPLATE__`, default `https://{username}.user.chat.fde2e.com`):
  `GET /goods/` (active items incl. `publicKeyEnc`), `GET /goods/{id}`, `OPTIONS`
  (204 CORS `Access-Control-Allow-Origin: *`), `POST /goods/{id}/orders` (202/201
  `{order:{orderId,accepted:true}}`, writes local seller order). Seller offline → 503
  `E_SELLER_OFFLINE`; purchase flow: buyer encrypts input to seller `kemPub` → POST order
  → payment intent (`points/transfers` kind=payment refId=orderId) → confirm layer
  (trade password verifier from the account attribute) → `POST .../confirm` → relay `order.paid` to seller →
  seller delivers encrypted to `buyerKemPub` via relay `order.deliver` → buyer decrypts
  and order completes.
- `trade_*` WebMCP tools (21): `trade_get_me`, `trade_lookup_user`, `trade_get_user`,
  `trade_request_set_password`, `trade_unlock`, `trade_initiate_transfer`,
  `trade_initiate_payment`, `trade_cancel_intent`, `trade_list_intents`,
  `trade_get_intent`, `trade_list_ledger`, `trade_list_products`,
  `trade_browse_products`, `trade_get_product`, `trade_create_product`,
  `trade_unlist_product`, `trade_list_orders`, `trade_get_order`, `trade_order_decrypt`,
  `trade_order_deliver`, `trade_order_read_delivery`. All are AI-only (iframe FORBIDDEN).
- Config defines (rspack `createConfig`): `__COMM_ORIGIN__` (env `COMM_ORIGIN`, default
  empty = `__HIVE_API_ORIGIN__`) and `__USER_HOST_TEMPLATE__` (env `USER_HOST_TEMPLATE`).
