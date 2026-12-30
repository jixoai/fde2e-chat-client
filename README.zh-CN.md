# chat-demo

[English](README.md) | 简体中文

fork 自 [deepseek-ai/chat-demo](https://github.com/deepseek-ai/chat-demo)，部署在
[chat.fde2e.com](https://chat.fde2e.com)。仍是纯静态前端，无需应用后端。

Fork 变更：

- 默认网关为 Anthropic 兼容的 `https://fde2e.aiweb.xin`（`/v1/messages`、`/v1/models`），构建时可用 `API_ORIGIN` 覆盖。
- 登录走 Hive 的 OIDC 授权码 + PKCE（公共客户端 `chat-web`，scope `openid profile`），
  再用 OIDC access token 换取 chat 站点 Bearer 会话（`POST /api/chat/auth/oidc/exchange`）；
  chat 页面不直接收密码。首次使用时 Hive 为登录者创建并绑定专属 Magpie Key
  （`/api/chat/key/ensure`），从不暴露共享管理员 Key。匿名
  `GET https://hive.fde2e.com/api/chat/public-config` 只含模型/提示词配置。
- 模型配置由 Hive 下发：每条模型含 `id`、`displayName`、`thinkingEffort`
  （`low`/`medium`/`high`/`xhigh`/`max` 或 null）、`maxContextTokens`（或 null）。
  模型选择器只在输入框行内显示 `displayName`（依次回退 `/v1/models` 显示名、id）；
  思考开关开启且模型配置了 `thinkingEffort` 时请求带 `thinking: { type: "enabled" }`
  与 `output_config: { effort }`，关闭时只带 `thinking: { type: "disabled" }`；
  `maxContextTokens` 非空时按估算 token 截断最早的完整对话轮次。Hive 可通过
  `showModelSelector` 隐藏选择器。
- 单文件 HTML 小程序：内置 3D 中国象棋（仅人类与智能体对弈）等预设，支持导入、
  postMessage 桥接、工具调用与 `pushChat`；设置中的「小程序调试面板」默认关闭，开启后
  显示贴边浮动球，可查看日志、手动调用工具/触发推送。详见 [MINIAPP.md](MINIAPP.md)。
- 移除网关不提供的 DeepSeek 专属功能（文件 API、自动标题、语音输入/朗读、位置设置）；
  附件以内联图片/文本块发送。

## 运行

准备 Node.js 22.12+ 和 pnpm：

```sh
git clone https://github.com/deepseek-ai/chat-demo.git
cd chat-demo
pnpm install
pnpm dev
```

打开 http://localhost:8090 。

生成静态产物：

```sh
pnpm build
```

产物位于 `dist/`，可部署到静态服务器，也可直接打开 `dist/index.html`。直接打开时，浏览器和 API 服务需允许 `file://` 页面的存储与跨域请求。

## 功能

- 多会话、重命名与删除；编辑提问、重新生成和切换消息分支（IndexedDB 本地存储）。
- 流式回答、深度思考（含模型思考强度）、智能搜索与引用、停止/继续。
- 附件粘贴、拖拽与选择（图片/文本内联）；Markdown、代码高亮、KaTeX、Mermaid。
- 简体中文与英文、浅色/深色主题、移动端布局、输入框行内模型选择器、小程序面板与调试抽屉、顶部 fde2e LOGO、历史导入导出。
- 智能体运行时：AI 工具可管理本地小程序（`miniapp_list/get/create/update/delete/run/stop/list_running`，仅存 IndexedDB）、每会话最多同时运行 4 个小程序、管理「运行中」会话（`session_list/send_message/stop/set_background/request_user_input`，仅本页生命周期、侧栏置顶展示；会话中运行小程序或有对话即自动加入，用户可手动关闭）。每个会话条目一个状态点（默认蓝；输出中呼吸蓝；未读绿；会话异常红；等待用户输入橙）。跨会话消息通过单一全局订阅 `session:inbox` 路由注入。

## 数据

Hive chat 会话令牌与设置保存在浏览器 localStorage，登录者专属 Magpie Key 仅在当前页面内存中持有（不落盘）；会话及附件原件保存在 IndexedDB，本地数据按浏览器用户配置和站点源（origin）隔离——会话与消息的唯一信源在客户端本地，服务端只做数据通讯、不存储会话。发送对话、上传附件或小程序 `FDE2E_HOST.call("chat")` 时，相应内容会提交给配置的 API 服务；小程序文件保存在 IndexedDB（`fde2e-miniapp`）。

设置中的历史导入导出使用 ZIP 格式。导入会在确认并校验成功后替换全部本地会话和附件；导出包含会话与本地可用的图片原件，不包含 API Key、设置或非图片附件原件。格式与保留范围见[历史导入导出](src/services/chat/history/README.md)。

设置 → 数据管理 → 删除所有对话，会在确认后清空全部本地会话、附件原件和未发送的草稿，停止正在生成的回复并回到新对话。设置保留，已上传到 API 服务的文件不受影响。

## 开发

| 命令          | 用途                |
| ------------- | ------------------- |
| `pnpm dev`    | 启动开发服务器      |
| `pnpm build`  | 构建到 `dist/`      |
| `pnpm type`   | TypeScript 类型检查 |
| `pnpm lint`   | oxlint 检查         |
| `pnpm format` | oxfmt 格式化        |

[rspack.config.ts](rspack.config.ts) 默认连接 `https://fde2e.aiweb.xin`，`CHAT_CONFIG_URL` / `HIVE_API_ORIGIN` 可覆盖 Hive 端点（`HIVE_API_ORIGIN` 置空即关闭 Hive 登录并回退浏览器本地 Key）。`createConfig({ apiOrigin, devServer })` 支持自定义 API 地址和开发服务器代理。

```text
src/
  app/                 应用布局、主题与全局样式
  components/          聊天、设置、小程序面板与调试、Markdown 等界面组件
  i18n/                中英文文案
  services/
    api/               API 请求、SSE 与协议类型
    chat/              会话、消息分支、工具循环、上下文/思考字段、本地存储与历史导入导出
    miniapp/           单文件 HTML 校验/注入、iframe 桥接、预设、调试日志
    config.ts          运行时配置（Hive 登录 → 专属 Magpie Key → 本地 Key 回退，模型选项归一/默认回退）
    hive.ts            Hive OIDC（PKCE）登录、chat 会话与专属 Key 端点
    markdown/          Markdown 解析、代码高亮与图表
  utils/               通用工具
```

## 许可证

[MIT](LICENSE)。构建会将许可证复制到 `dist/LICENSE`，分发时请一并保留；第三方依赖遵循各自的许可证。
