/**
 * HTML 小程序（单文件 HTML）在 chat.fde2e.com 的宿主协议。
 *
 * 协议（parent ⇄ sandbox iframe，iframe 为 `<sandbox="allow-scripts">` opaque origin）：
 *   in  { type: "fde2e:miniapp:tool", requestId, name, args }              宿主 → 页面（DOM/语义工具）
 *   out { type: "fde2e:miniapp:result", requestId, ok, result | error }    页面 → 宿主
 *   out { type: "fde2e:miniapp:ready", version, title, actions, state }    页面 → 宿主（首帧）
 *   out { type: "fde2e:miniapp:semantic", version, actions, state }        页面 → 宿主（状态变化）
 *   out { type: "fde2e:miniapp:host-call", requestId, name, args }         页面 → 宿主（能力白名单 chat）
 *   in  { type: "fde2e:miniapp:host-result", requestId, ok, result | error }宿主 → 页面
 *   out { type: "fde2e:miniapp:push-chat", requestId, text }               页面 → 宿主（主动触发 AI 对话）
 *   out { type: "fde2e:miniapp:notice", requestId, notice, options? }       页面 → 宿主（结构化通知卡片 v3；options.run=false 仅写卡片；options.hidden=true 写会话/触发模型但不渲染卡片）
 *   in  { type: "fde2e:miniapp:notice-result", requestId, ok, result?, error? } 宿主 → 页面
 *   in  { type: "fde2e:miniapp:identity", instanceId }                     宿主 → 页面（运行实例 UUID；FDE2E_HOST.instanceId 可读）
 *   out { type: "fde2e:miniapp:webmcp", requestId, op, name?, args? }      页面 → 宿主（调用统一 WebMCP 注册表）
 *   in  { type: "fde2e:miniapp:webmcp-result", requestId, ok, result|error } 宿主 → 页面
 *   in  { type: "fde2e:miniapp:event", topic, data, seq, from? }           宿主 → 页面（someevents 事件投递）
 *   out { type: "fde2e:miniapp:env", env }                                  页面 → 宿主（容器尺寸/方向/设备上报）
 *   in  { type: "fde2e:miniapp:screenshot", requestId, selector?, source }  宿主 → 页面（SnapDOM 截屏）
 *   out { type: "fde2e:miniapp:screenshot-result", requestId, ok, dataUrl?, width?, height?, bytes?, error? } 页面 → 宿主
 *
 * 页面可见 API：
 *   window.FDE2E_HOST.env                                          → {width,height,orientation,device}（实时容器环境）
 *       并在容器尺寸变化时派发 window 自定义事件 `fde2e:miniapp:env`（detail=env）。
 *   window.FDE2E_HOST.call("chat", { prompt, system?, maxTokens? }) → Promise<{text}>
 *        宿主把 prompt 作为一条用户消息追加到当前活跃会话（没有活跃会话时新建），走正常流式回复，
 *        等回复完成返回 assistant 文本（会话/消息只保存在客户端本地 IndexedDB，服务端不存储）。
 *   window.FDE2E_HOST.pushChat(text)                                → 向当前会话推送一条用户消息并触发 AI 回复
 *   window.FDE2E_HOST.instanceId                                    → 当前运行实例 UUID（宿主经 fde2e:miniapp:identity 下发）
 *   window.FDE2E_HOST.notify(notice, options?)                      → Promise<{ok, sessionId, toolsCalled}>
 *       发送结构化通知卡片 v3 {name, description, shortDescription?, text?, command?, kind?, app?, instanceId?}：
 *       name 是事件/工具名称（如「黑方落子」），description 完整描述（展开/给模型），shortDescription 可选短文案（卡片主文案优先），
 *       text 可选兜底短文案，command 给模型看且不渲染；默认触发模型回合（options.run=false 仅写卡片）；
 *       options.hidden=true（协议 v3）：仍写入会话并触发模型回合/进入模型上下文（投影文本不变），但不在聊天消息列表渲染卡片，
 *       用于 AI 回合触发等仅供模型消费的通知；与 options.run 独立（hidden 触发通常 run:true）；
 *       result: {ok, sessionId, toolsCalled}；失败 reject 稳定错误码。
 *   window.FDE2E_WEBMCP.listTools()                                 → Promise<工具摘要列表>
 *   window.FDE2E_WEBMCP.call(name, args)                            → Promise<工具结果（JSON）>
 *   window.addEventListener("fde2e:miniapp:event", e => e.detail)   → 订阅事件（{topic, data, seq, from}）
 *   window.FDE2E_APP（兼容 window.FDE2E_GAME）= { listActions(), getState(), apply(action, args), onEvent? }
 *
 * 安全边界：
 * - 只接受来自当前 iframe 的消息；参数/结果有大小上限；页面文本一律按不可信数据处理。
 * - 页面永远拿不到 API Key；host-call 的结果只带文本或稳定错误码。
 */

/** 注入的 runtime 版本；改协议时递增（inject 用它做幂等替换）。 */
export const MINIAPP_RUNTIME_VERSION = 7

export const MINIAPP_RUNTIME_SCRIPT_ID = 'fde2e-miniapp-bridge'
export const MINIAPP_RUNTIME_MARKER_BEGIN = 'fde2e-miniapp-bridge begin'
export const MINIAPP_RUNTIME_MARKER_END = 'fde2e-miniapp-bridge end'

export const MINIAPP_TOOL_MESSAGE = 'fde2e:miniapp:tool'
export const MINIAPP_READY_MESSAGE = 'fde2e:miniapp:ready'
export const MINIAPP_SEMANTIC_MESSAGE = 'fde2e:miniapp:semantic'
export const MINIAPP_RESULT_MESSAGE = 'fde2e:miniapp:result'
export const MINIAPP_HOST_CALL_MESSAGE = 'fde2e:miniapp:host-call'
export const MINIAPP_HOST_RESULT_MESSAGE = 'fde2e:miniapp:host-result'
export const MINIAPP_PUSH_CHAT_MESSAGE = 'fde2e:miniapp:push-chat'
export const MINIAPP_NOTICE_MESSAGE = 'fde2e:miniapp:notice'
export const MINIAPP_NOTICE_RESULT_MESSAGE = 'fde2e:miniapp:notice-result'
export const MINIAPP_IDENTITY_MESSAGE = 'fde2e:miniapp:identity'
export const MINIAPP_WEBMCP_MESSAGE = 'fde2e:miniapp:webmcp'
export const MINIAPP_WEBMCP_RESULT_MESSAGE = 'fde2e:miniapp:webmcp-result'
export const MINIAPP_EVENT_MESSAGE = 'fde2e:miniapp:event'
export const MINIAPP_ENV_MESSAGE = 'fde2e:miniapp:env'
export const MINIAPP_SCREENSHOT_MESSAGE = 'fde2e:miniapp:screenshot'
export const MINIAPP_SCREENSHOT_RESULT_MESSAGE = 'fde2e:miniapp:screenshot-result'

/** 截屏结果消息单独上限（PNG dataURL 可能达数 MB；常规桥消息仍是 64KB） */
export const MAX_SCREENSHOT_MESSAGE_BYTES = 6 * 1024 * 1024
/** 截屏（SnapDOM 渲染）超时 */
export const SCREENSHOT_TIMEOUT_MS = 25_000
/** 截屏 PNG 最小/最大边长（防异常尺寸） */
export const MINIAPP_SCREENSHOT_MAX_SIDE = 4096

/** iframe → 宿主 WebMCP 调用参数上限（JSON 字节） */
export const MINIAPP_WEBMCP_ARGS_MAX_BYTES = 32 * 1024
/** 宿主 → iframe WebMCP 结果上限（JSON 字节） */
export const MINIAPP_WEBMCP_RESULT_MAX_BYTES = 64 * 1024
/** WebMCP 调用超时 */
export const MINIAPP_WEBMCP_TIMEOUT_MS = 60_000

/** 单文件 HTML 上限（UTF-8 字节） */
export const MAX_HTML_APP_BYTES = 4 * 1024 * 1024

/** 页面 → 宿主单条消息上限 */
export const MAX_BRIDGE_MESSAGE_BYTES = 64 * 1024
/** 单次工具结果交给模型的上限（UTF-8 字节） */
export const MAX_TOOL_RESULT_BYTES = 8 * 1024
/** 宿主 → 页面参数字符上限 */
export const MAX_TOOL_ARGS_BYTES = 32 * 1024
/** 普通工具超时 */
export const TOOL_TIMEOUT_MS = 6_000
/** html_wait 超时（等待本身最多 10s） */
export const WAIT_TIMEOUT_MS = 12_000
/** host-call chat 参数/结果上限 */
export const HOST_CHAT_PROMPT_MAX_BYTES = 16 * 1024
export const HOST_CHAT_SYSTEM_MAX_BYTES = 4 * 1024
export const HOST_CHAT_MAX_TOKENS_MIN = 1
export const HOST_CHAT_MAX_TOKENS_MAX = 1024
export const HOST_CHAT_RESULT_MAX_BYTES = 64 * 1024
export const HOST_CHAT_TIMEOUT_MS = 60_000
export const HOST_CHAT_MAX_CONCURRENCY = 2
/** push-chat 文本上限 */
export const PUSH_CHAT_MAX_BYTES = 4 * 1024
/** notice 协议 v2 上限：name ≤ 120 字节（必填）、description/text/command ≤ 2048 字节、shortDescription ≤ 240 字节、app/instanceId ≤ 64 字节 */
export const MINIAPP_NOTICE_NAME_MAX_BYTES = 120
export const MINIAPP_NOTICE_DESCRIPTION_MAX_BYTES = 2048
export const MINIAPP_NOTICE_SHORT_DESCRIPTION_MAX_BYTES = 240
export const MINIAPP_NOTICE_TEXT_MAX_BYTES = 2048
export const MINIAPP_NOTICE_COMMAND_MAX_BYTES = 2048
export const MINIAPP_NOTICE_APP_MAX_BYTES = 64
export const MINIAPP_NOTICE_INSTANCE_ID_MAX_BYTES = 64
export const MINIAPP_NOTICE_KINDS = ['info', 'move', 'result', 'hint', 'error'] as const
export type MiniAppNoticeKind = (typeof MINIAPP_NOTICE_KINDS)[number]
/** notice-result 超时（复用 host-call 60s） */
export const MINIAPP_NOTICE_TIMEOUT_MS = 60_000
/** 同一实例 concurrently in-flight notice 上限 */
export const MINIAPP_NOTICE_MAX_CONCURRENCY = 4

/**
 * 注入到页面里的 runtime 源码（IIFE，重复执行安全）。
 * 在 opaque origin 的 iframe 里运行，只通过 postMessage 与宿主说话。
 */
export const MINIAPP_RUNTIME_SOURCE = String.raw`(function () {
  "use strict";
  var VERSION = __FDE2E_RUNTIME_VERSION__;
  var DOC_ID = "doc-" + Date.now().toString(36) + "-" + Math.floor(Math.random() * 1e9).toString(36);
  try { window.__FDE2E_DOC_ID__ = DOC_ID; } catch (error) { /* no-op */ }
  var TOOL_MESSAGE = "fde2e:miniapp:tool";
  var READY_MESSAGE = "fde2e:miniapp:ready";
  var SEMANTIC_MESSAGE = "fde2e:miniapp:semantic";
  var RESULT_MESSAGE = "fde2e:miniapp:result";
  var HOST_CALL_MESSAGE = "fde2e:miniapp:host-call";
  var HOST_RESULT_MESSAGE = "fde2e:miniapp:host-result";
  var PUSH_CHAT_MESSAGE = "fde2e:miniapp:push-chat";
  var NOTICE_MESSAGE = "fde2e:miniapp:notice";
  var NOTICE_RESULT_MESSAGE = "fde2e:miniapp:notice-result";
  var IDENTITY_MESSAGE = "fde2e:miniapp:identity";
  var WEBMCP_MESSAGE = "fde2e:miniapp:webmcp";
  var WEBMCP_RESULT_MESSAGE = "fde2e:miniapp:webmcp-result";
  var EVENT_MESSAGE = "fde2e:miniapp:event";
  var ENV_MESSAGE = "fde2e:miniapp:env";
  var SCREENSHOT_MESSAGE = "fde2e:miniapp:screenshot";
  var SCREENSHOT_RESULT_MESSAGE = "fde2e:miniapp:screenshot-result";
  var SCREENSHOT_MAX_DATA_URL = 4600000;
  var WEBMCP_TIMEOUT_MS = 60000;
  var WEBMCP_MAX_ARGS_BYTES = 32768;
  var HOST_CAPABILITIES = ["chat"];
  var HOST_TIMEOUT_MS = 60000;
  var HOST_MAX_CONCURRENCY = 2;
  var HOST_MAX_ARGS_BYTES = 32768;
  var NOTICE_TIMEOUT_MS = 60000;
  var NOTICE_NAME_MAX_BYTES = 120;
  var NOTICE_DESCRIPTION_MAX_BYTES = 2048;
  var NOTICE_SHORT_DESCRIPTION_MAX_BYTES = 240;
  var NOTICE_TEXT_MAX_BYTES = 2048;
  var NOTICE_COMMAND_MAX_BYTES = 2048;
  var NOTICE_APP_MAX_BYTES = 64;
  var NOTICE_INSTANCE_ID_MAX_BYTES = 64;
  var NOTICE_KINDS = ["info", "move", "result", "hint", "error"];
  var NOTICE_MAX_CONCURRENCY = 4;
  var MAX_ARGS_CHARS = 32768;
  var MAX_TEXT = 4000;
  var MAX_ELEMENTS = 80;
  var MAX_ACTION_NAMES = 24;
  var ACTION_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
  var INTERACTIVE = 'a[href],button,input,select,textarea,summary,[role="button"],[role="link"],[role="checkbox"],[role="switch"],[role="tab"],[role="menuitem"],[tabindex],[onclick]';

  function byteLength(text) {
    if (typeof TextEncoder !== "undefined") {
      try { return new TextEncoder().encode(text).length; } catch (error) { /* fall through */ }
    }
    var bytes = 0;
    for (var i = 0; i < text.length; i += 1) {
      var code = text.charCodeAt(i);
      if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) { bytes += 4; i += 1; }
      else bytes += 3;
    }
    return bytes;
  }

  function hostReject(code, detail) {
    return new Error(detail ? code + ": " + detail : code);
  }
  function validateHostChatArgs(payload) {
    var prompt = payload.prompt;
    if (typeof prompt !== "string" || prompt.replace(/\s+/g, "") === "") return "缺少 prompt";
    if (byteLength(prompt) > 16384) return "prompt 超过 16KB";
    if (payload.system !== undefined) {
      if (typeof payload.system !== "string") return "system 必须是字符串";
      if (byteLength(payload.system) > 4096) return "system 超过 4KB";
    }
    if (payload.maxTokens !== undefined) {
      var max = payload.maxTokens;
      if (typeof max !== "number" || !isFinite(max) || Math.floor(max) !== max) return "maxTokens 必须是整数";
      if (max < 1 || max > 1024) return "maxTokens 超出 1..1024";
    }
    return "";
  }
  function hostCall(name, args) {
    var hostPending = window.__FDE2E_MINIAPP_HOST_PENDING__;
    var hostPendingByCap = window.__FDE2E_MINIAPP_HOST_PENDING_BY_CAP__;
    var hostSeqRef = window.__FDE2E_MINIAPP_HOST_SEQ__;
    return new Promise(function (resolve, reject) {
      if (typeof name !== "string" || HOST_CAPABILITIES.indexOf(name) < 0) {
        reject(hostReject("HOST_UNAVAILABLE", "未开放的宿主能力"));
        return;
      }
      var payload = args === undefined ? {} : args;
      if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
        reject(hostReject("HOST_UNAVAILABLE", "参数必须是对象"));
        return;
      }
      var encoded;
      try { encoded = JSON.stringify(payload); } catch (error) { encoded = null; }
      if (encoded === null || byteLength(encoded) > HOST_MAX_ARGS_BYTES) {
        reject(hostReject("HOST_UNAVAILABLE", "参数超过上限"));
        return;
      }
      if (name === "chat") {
        var problem = validateHostChatArgs(payload);
        if (problem !== "") {
          reject(hostReject("CHAT_FAILED", problem));
          return;
        }
      }
      var active = hostPendingByCap.value[name] || 0;
      if (active >= HOST_MAX_CONCURRENCY) {
        reject(hostReject("RATE_LIMITED", "同一能力最多 2 个在途请求"));
        return;
      }
      hostSeqRef.value += 1;
      var requestId = "h" + hostSeqRef.value + "-" + Date.now().toString(36);
      var timer = setTimeout(function () {
        if (!hostPending.value[requestId]) return;
        delete hostPending.value[requestId];
        hostPendingByCap.value[name] = Math.max(0, (hostPendingByCap.value[name] || 1) - 1);
        reject(hostReject("HOST_TIMEOUT", "宿主请求超时"));
      }, HOST_TIMEOUT_MS);
      hostPending.value[requestId] = {
        name: name,
        timer: timer,
        resolve: resolve,
        reject: reject
      };
      hostPendingByCap.value[name] = active + 1;
      post({ type: HOST_CALL_MESSAGE, requestId: requestId, name: name, args: payload });
    });
  }
  function webMcpPendingRef() {
    if (!window.__FDE2E_WEBMCP_PENDING__) window.__FDE2E_WEBMCP_PENDING__ = { value: {}, seq: 0 };
    return window.__FDE2E_WEBMCP_PENDING__;
  }
  function webMcpRequest(op, payload, timeoutMs) {
    var ref = webMcpPendingRef();
    ref.seq += 1;
    var requestId = "w" + ref.seq + "-" + Date.now().toString(36);
    var timer = setTimeout(function () {
      if (!ref.value[requestId]) return;
      delete ref.value[requestId];
      rejectPending(ref, requestId, hostReject("WEBMCP_TIMEOUT", "宿主工具调用超时"));
    }, timeoutMs);
    return new Promise(function (resolve, reject) {
      ref.value[requestId] = { resolve: resolve, reject: reject, timer: timer };
      var message = { type: WEBMCP_MESSAGE, requestId: requestId, op: op };
      if (payload && typeof payload === "object") {
        for (var key in payload) {
          if (Object.prototype.hasOwnProperty.call(payload, key)) message[key] = payload[key];
        }
      }
      post(message);
    });
  }
  function rejectPending(ref, requestId, error) {
    var pending = ref.value[requestId];
    if (!pending) return;
    delete ref.value[requestId];
    clearTimeout(pending.timer);
    pending.reject(error);
  }
  function listWebMcpTools() {
    return webMcpRequest("listTools", {}, 30000);
  }
  function callWebMcpTool(name, args) {
    if (typeof name !== "string" || name.length < 1 || name.length > 64 || !/^[A-Za-z0-9_-]+$/.test(name)) {
      return Promise.reject(hostReject("UNKNOWN_TOOL", "工具名不合法"));
    }
    var payload = args === undefined ? {} : args;
    if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
      return Promise.reject(hostReject("INVALID_ARGUMENTS", "参数必须是对象"));
    }
    var encoded;
    try { encoded = JSON.stringify(payload); } catch (error) { encoded = null; }
    if (encoded === null) return Promise.reject(hostReject("INVALID_ARGUMENTS", "参数无法序列化"));
    if (byteLength(encoded) > WEBMCP_MAX_ARGS_BYTES) {
      return Promise.reject(hostReject("HTML_APP_TOO_LARGE", "参数超过 32KB"));
    }
    return webMcpRequest("call", { name: name, args: payload }, WEBMCP_TIMEOUT_MS);
  }
  function handleWebMcpResult(data) {
    var requestId = typeof data.requestId === "string" ? data.requestId.slice(0, 64) : "";
    if (requestId === "") return;
    var ref = webMcpPendingRef();
    var pending = ref.value[requestId];
    if (!pending) return;
    delete ref.value[requestId];
    clearTimeout(pending.timer);
    if (data.ok === true) {
      if (data.result !== undefined) pending.resolve(data.result);
      else if (typeof data.text === "string") {
        try { pending.resolve(JSON.parse(data.text)); } catch (error) { pending.resolve(data.text); }
      } else pending.resolve(null);
      return;
    }
    var error = typeof data.error === "string" && data.error !== "" ? data.error.slice(0, 200) : "TOOL_ERROR";
    pending.reject(new Error(error));
  }
  function handleEvent(data) {
    var topic = typeof data.topic === "string" ? data.topic.slice(0, 200) : "";
    var seq = typeof data.seq === "number" ? data.seq : Number(data.seq) || 0;
    var from = typeof data.from === "string" ? data.from.slice(0, 128) : "";
    var detail = { type: EVENT_MESSAGE, topic: topic, data: data.data, seq: seq, from: from };
    try {
      var eventMessage = new MessageEvent(EVENT_MESSAGE, { data: detail });
      eventMessage.topic = detail.topic;
      eventMessage.seq = detail.seq;
      eventMessage.from = detail.from;
      window.dispatchEvent(eventMessage);
    } catch (error) {
      try {
        window.dispatchEvent(new MessageEvent(EVENT_MESSAGE, { data: detail }));
      } catch (ignored2) { /* no-op */ }
    }
    try {
      window.dispatchEvent(new CustomEvent(EVENT_MESSAGE, { detail: detail }));
    } catch (error) {
      try {
        var fallback = document.createEvent("CustomEvent");
        fallback.initCustomEvent(EVENT_MESSAGE, false, false, detail);
        window.dispatchEvent(fallback);
      } catch (ignored) { /* no-op */ }
    }
    var api = window.FDE2E_APP || window.FDE2E_GAME || null;
    if (api !== null && typeof api === "object" && typeof api.onEvent === "function") {
      try {
        var result = api.onEvent(detail);
        if (result && typeof result.then === "function") result.catch(function () {});
      } catch (error) { /* page handler errors ignored */ }
    }
  }
  if (!window.__FDE2E_WEBMCP_API__) {
    window.__FDE2E_WEBMCP_API__ = {
      listTools: listWebMcpTools,
      call: callWebMcpTool,
      onEvent: null
    };
  }
  try {
    Object.defineProperty(window, "FDE2E_WEBMCP", { value: window.__FDE2E_WEBMCP_API__, configurable: true, writable: true });
  } catch (error) {
    window.FDE2E_WEBMCP = window.__FDE2E_WEBMCP_API__;
  }
  function noticePendingRef() {
    if (!window.__FDE2E_MINIAPP_NOTICE_PENDING__) {
      window.__FDE2E_MINIAPP_NOTICE_PENDING__ = { value: {}, seq: 0, inFlight: 0 };
    }
    return window.__FDE2E_MINIAPP_NOTICE_PENDING__;
  }
  var instanceIdState = { value: "" };
  function handleIdentity(data) {
    var id = typeof data.instanceId === "string" ? data.instanceId : "";
    if (id.length < 1 || id.length > 64) return;
    instanceIdState.value = id;
    try { window.__FDE2E_INSTANCE_ID__ = id; } catch (error) { /* no-op */ }
    try {
      window.dispatchEvent(new CustomEvent("fde2e:miniapp:identity", { detail: { instanceId: id } }));
    } catch (error) { /* no-op */ }
  }
  function validateNotice(notice, options) {
    if (notice === null || typeof notice !== "object" || Array.isArray(notice)) {
      return { problem: "notice 必须是对象" };
    }
    var name = notice.name;
    if (typeof name !== "string" || name.replace(/\s+/g, "") === "") {
      return { problem: "缺少 name" };
    }
    if (byteLength(name) > NOTICE_NAME_MAX_BYTES) {
      return { problem: "name 超过 120 字节" };
    }
    var description = notice.description;
    if (typeof description !== "string" || description.replace(/\s+/g, "") === "") {
      return { problem: "缺少 description" };
    }
    if (byteLength(description) > NOTICE_DESCRIPTION_MAX_BYTES) {
      return { problem: "description 超过 2KB" };
    }
    if (notice.shortDescription !== undefined && notice.shortDescription !== null) {
      if (typeof notice.shortDescription !== "string") return { problem: "shortDescription 必须是字符串" };
      if (byteLength(notice.shortDescription) > NOTICE_SHORT_DESCRIPTION_MAX_BYTES) {
        return { problem: "shortDescription 超过 240 字节" };
      }
    }
    if (notice.text !== undefined && notice.text !== null) {
      if (typeof notice.text !== "string") return { problem: "text 必须是字符串" };
      if (byteLength(notice.text) > NOTICE_TEXT_MAX_BYTES) return { problem: "text 超过 2KB" };
    }
    if (notice.command !== undefined && notice.command !== null) {
      if (typeof notice.command !== "string") return { problem: "command 必须是字符串" };
      if (byteLength(notice.command) > NOTICE_COMMAND_MAX_BYTES) return { problem: "command 超过 2KB" };
    }
    if (notice.kind !== undefined && notice.kind !== null && NOTICE_KINDS.indexOf(notice.kind) < 0) {
      return { problem: "kind 不在 info|move|result|hint|error" };
    }
    if (notice.app !== undefined && notice.app !== null) {
      if (typeof notice.app !== "string") return { problem: "app 必须是字符串" };
      if (byteLength(notice.app) > NOTICE_APP_MAX_BYTES) return { problem: "app 超过 64 字节" };
    }
    if (notice.instanceId !== undefined && notice.instanceId !== null) {
      if (typeof notice.instanceId !== "string") return { problem: "instanceId 必须是字符串" };
      if (byteLength(notice.instanceId) > NOTICE_INSTANCE_ID_MAX_BYTES) return { problem: "instanceId 超过 64 字节" };
    }
    var run = true;
    var hidden = false;
    if (options !== undefined && options !== null) {
      if (typeof options !== "object" || Array.isArray(options)) {
        return { problem: "options 必须是对象" };
      }
      if (options.run !== undefined && typeof options.run !== "boolean") {
        return { problem: "options.run 必须是布尔值" };
      }
      if (options.run === false) run = false;
      if (options.hidden !== undefined && typeof options.hidden !== "boolean") {
        return { problem: "options.hidden 必须是布尔值" };
      }
      if (options.hidden === true) hidden = true;
    }
    var shortDescription = typeof notice.shortDescription === "string" && notice.shortDescription !== ""
      ? notice.shortDescription
      : "";
    var text = shortDescription !== ""
      ? shortDescription
      : (typeof notice.text === "string" && notice.text !== "" ? notice.text : description);
    var value = {
      name: name,
      description: description,
      text: text,
      kind: typeof notice.kind === "string" ? notice.kind : "info"
    };
    if (shortDescription !== "") value.shortDescription = shortDescription;
    if (typeof notice.command === "string" && notice.command !== "") value.command = notice.command;
    if (typeof notice.app === "string" && notice.app !== "") value.app = notice.app;
    if (typeof notice.instanceId === "string" && notice.instanceId !== "") value.instanceId = notice.instanceId;
    return { value: value, run: run, hidden: hidden };
  }
  function notify(notice, options) {
    var checked = validateNotice(notice, options);
    if (checked.problem) {
      return Promise.reject(hostReject("CHAT_FAILED", checked.problem));
    }
    var ref = noticePendingRef();
    if (ref.inFlight >= NOTICE_MAX_CONCURRENCY) {
      return Promise.reject(hostReject("RATE_LIMITED", "同一小程序最多 4 个在途通知"));
    }
    ref.seq += 1;
    ref.inFlight += 1;
    var requestId = "n" + ref.seq + "-" + Date.now().toString(36) + "-" + Math.floor(Math.random() * 1679616).toString(36);
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        var pending = ref.value[requestId];
        if (!pending) return;
        delete ref.value[requestId];
        ref.inFlight = Math.max(0, ref.inFlight - 1);
        reject(hostReject("HOST_TIMEOUT", "宿主通知超时"));
      }, NOTICE_TIMEOUT_MS);
      ref.value[requestId] = { timer: timer, resolve: resolve, reject: reject };
      post({
        type: NOTICE_MESSAGE,
        requestId: requestId,
        notice: checked.value,
        options: { run: checked.run, hidden: checked.hidden }
      });
    });
  }
  function handleNoticeResult(data) {
    var requestId = typeof data.requestId === "string" ? data.requestId.slice(0, 64) : "";
    if (requestId === "") return;
    var ref = noticePendingRef();
    var pending = ref.value[requestId];
    if (!pending) return;
    delete ref.value[requestId];
    ref.inFlight = Math.max(0, ref.inFlight - 1);
    clearTimeout(pending.timer);
    if (data.ok === true) {
      var result = data.result && typeof data.result === "object" && !Array.isArray(data.result) ? data.result : {};
      var sessionId = typeof result.sessionId === "string" ? result.sessionId.slice(0, 128) : "";
      var toolsCalled = typeof result.toolsCalled === "number" && isFinite(result.toolsCalled) && result.toolsCalled >= 0
        ? Math.floor(result.toolsCalled)
        : 0;
      pending.resolve({ ok: true, sessionId: sessionId, toolsCalled: toolsCalled });
      return;
    }
    var error = typeof data.error === "string" && data.error !== "" ? data.error.slice(0, 200) : "CHAT_FAILED";
    pending.reject(new Error(error));
  }
  function pushChat(text, options) {
    if (typeof text !== "string" || text.replace(/\s+/g, "") === "") {
      throw hostReject("CHAT_FAILED", "缺少 text");
    }
    if (byteLength(text) > 4096) {
      throw hostReject("CHAT_FAILED", "text 超过 4KB");
    }
    var requestId = "p" + Date.now().toString(36) + "-" + Math.floor(Math.random() * 1e6);
    var message = { type: PUSH_CHAT_MESSAGE, requestId: requestId, text: text };
    if (options && typeof options === "object") {
      if (typeof options.system === "string" && options.system !== "") {
        message.system = options.system.slice(0, 2000);
      }
    }
    post(message);
    return { queued: true, requestId: requestId };
  }
  var envHostDevice = "";
  function computeEnv() {
    var w = Math.max(0, Math.round(window.innerWidth || 0));
    var h = Math.max(0, Math.round(window.innerHeight || 0));
    var orientation = w > h && w > 0 && h > 0 ? "landscape" : "portrait";
    var device = envHostDevice === "mobile" || envHostDevice === "desktop"
      ? envHostDevice
      : (w > 0 && w < 768 ? "mobile" : "desktop");
    return { width: w, height: h, orientation: orientation, device: device };
  }
  function envSignature(env) {
    return env.width + "x" + env.height + "|" + env.orientation + "|" + env.device;
  }
  if (!window.__FDE2E_MINIAPP_ENV_STATE__) {
    window.__FDE2E_MINIAPP_ENV_STATE__ = { env: computeEnv(), sig: "", seq: 0, lastPost: 0 };
  }
  var envState = window.__FDE2E_MINIAPP_ENV_STATE__;
  envState.env = computeEnv();
  envState.sig = envSignature(envState.env);
  function dispatchEnvEvent(env) {
    try {
      var event = new CustomEvent(ENV_MESSAGE, { detail: env });
      window.dispatchEvent(event);
    } catch (error) {
      try {
        var fallback = document.createEvent("CustomEvent");
        fallback.initCustomEvent(ENV_MESSAGE, false, false, env);
        window.dispatchEvent(fallback);
      } catch (ignored) { /* no-op */ }
    }
  }
  function updateEnv(force) {
    var next = computeEnv();
    var sig = envSignature(next);
    if (!force && sig === envState.sig) return;
    envState.env = next;
    envState.sig = sig;
    dispatchEnvEvent(next);
    var now = Date.now();
    var postEnv = function () {
      var current = computeEnv();
      envState.env = current;
      envState.lastPost = Date.now();
      envState.seq += 1;
      post({ type: ENV_MESSAGE, env: current, seq: envState.seq });
    };
    if (force || now - envState.lastPost > 200) {
      postEnv();
    } else if (!envState.postTimer) {
      // 节流窗口内的变化：窗口结束补发一次最新 env（避免丢失最终尺寸）
      envState.postTimer = setTimeout(function () {
        envState.postTimer = null;
        postEnv();
      }, 220 - (now - envState.lastPost));
    }
  }
  function scheduleEnvUpdate() {
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(function () { updateEnv(false); });
    } else {
      setTimeout(function () { updateEnv(false); }, 30);
    }
  }
  try {
    if (!window.__FDE2E_MINIAPP_ENV_LISTENERS__) {
      window.__FDE2E_MINIAPP_ENV_LISTENERS__ = true;
      window.addEventListener("resize", scheduleEnvUpdate);
      if (typeof window.matchMedia === "function") {
        try {
          var orientationQuery = window.matchMedia("(orientation: portrait)");
          if (orientationQuery && typeof orientationQuery.addEventListener === "function") {
            orientationQuery.addEventListener("change", scheduleEnvUpdate);
          }
        } catch (ignoredMq) { /* no-op */ }
      }
    }
  } catch (ignoredResize) { /* no-op */ }
  function handleHostEnvHint(data) {
    var env = data && typeof data.env === "object" && data.env !== null ? data.env : null;
    if (!env) return;
    var changed = false;
    if (env.device === "mobile" || env.device === "desktop") {
      if (envHostDevice !== env.device) { envHostDevice = env.device; changed = true; }
    }
    if (env.width === "string" || typeof env.width === "number") {
      var hostW = Number(env.width);
      var hostH = Number(env.height);
      // 宿主回报容器的逻辑尺寸：仅在容器尺寸与自身窗口不一致时（例如宿主对 iframe 做了缩放补偿）作为参考。
      if (isFinite(hostW) && hostW > 0 && isFinite(hostH) && hostH > 0) {
        envState.hostWidth = Math.round(hostW);
        envState.hostHeight = Math.round(hostH);
      }
    }
    // 宿主 env hint 到来时强制回发当前 env：宿主依赖它触发 DPR/容器补偿观测（即使本页签名未变）
    updateEnv(true);
    if (!changed) {
      // 签名未变也要让页面侧事件接收者得知 hint 已处理（不重复派发事件）
    }
  }
  function bytesToBase64(bytes) {
    var chunk = 0x8000;
    var binary = "";
    for (var i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }
  function loadSnapdom(source) {
    if (window.__FDE2E_SNAPDOM_API__ && typeof window.__FDE2E_SNAPDOM_API__.snapdom === "function") {
      return window.__FDE2E_SNAPDOM_API__;
    }
    if (typeof source !== "string" || source.length < 40) {
      throw new Error("SNAPDOM_UNAVAILABLE");
    }
    var factory = new Function('"use strict";' + source);
    var api = factory();
    if (!api || typeof api.snapdom !== "function") {
      throw new Error("SNAPDOM_UNAVAILABLE");
    }
    window.__FDE2E_SNAPDOM_API__ = api;
    return api;
  }
  function handleScreenshot(data) {
    var requestId = typeof data.requestId === "string" ? data.requestId.slice(0, 64) : "";
    if (requestId === "") return;
    var finishError = function (code) {
      post({ type: SCREENSHOT_RESULT_MESSAGE, requestId: requestId, ok: false, error: code });
    };
    var selector = typeof data.selector === "string" && data.selector !== "" ? data.selector : "";
    var target = null;
    if (selector !== "") {
      try {
        target = document.querySelector(selector);
      } catch (error) {
        finishError("INVALID_SELECTOR");
        return;
      }
      if (!target) {
        finishError("TARGET_NOT_FOUND");
        return;
      }
    } else {
      target = document.documentElement;
    }
    var api;
    try {
      api = loadSnapdom(data.source);
    } catch (error) {
      finishError("SNAPDOM_UNAVAILABLE");
      return;
    }
    var rect = target && target.getBoundingClientRect ? target.getBoundingClientRect() : { width: 0, height: 0 };
    var width = Math.max(1, Math.round(rect.width || window.innerWidth || 1));
    var height = Math.max(1, Math.round(rect.height || window.innerHeight || 1));
    var done = function (dataUrl, meta) {
      if (typeof dataUrl !== "string" || dataUrl.indexOf("data:image/png") !== 0) {
        finishError("SCREENSHOT_FAILED");
        return;
      }
      if (dataUrl.length > SCREENSHOT_MAX_DATA_URL) {
        finishError("SCREENSHOT_TOO_LARGE");
        return;
      }
      var comma = dataUrl.indexOf(",");
      var bytes = Math.max(0, Math.round(((dataUrl.length - comma - 1) * 3) / 4));
      post({
        type: SCREENSHOT_RESULT_MESSAGE,
        requestId: requestId,
        ok: true,
        dataUrl: dataUrl,
        width: Math.max(1, Math.round((meta && meta.w) || width)),
        height: Math.max(1, Math.round((meta && meta.h) || height)),
        bytes: bytes
      });
    };
    var fail = function () { finishError("SCREENSHOT_FAILED"); };
    try {
      var options = { format: "png", type: "png", dpr: 1, scale: 1 };
      // 截到整页/目标元素；上限由 clamp 保证不会过大。
      api.snapdom.toBlob(target, options).then(function (blob) {
        if (!blob || typeof blob.arrayBuffer !== "function") { fail(); return; }
        blob.arrayBuffer().then(function (buffer) {
          try {
            var bytes = new Uint8Array(buffer);
            var b64 = bytesToBase64(bytes);
            done("data:image/png;base64," + b64, { w: width, h: height });
          } catch (error) {
            fail();
          }
        }, fail);
      }, fail);
    } catch (error) {
      fail();
    }
  }
  if (window.__FDE2E_MINIAPP_BRIDGE__ && window.__FDE2E_MINIAPP_BRIDGE__.version === VERSION) {
    return;
  }
  window.__FDE2E_MINIAPP_BRIDGE__ = { version: VERSION };
  var hostPendingRef = { value: {} };
  var hostPendingByCapRef = { value: {} };
  var hostSeqRef = { value: 0 };
  window.__FDE2E_MINIAPP_HOST_PENDING__ = hostPendingRef;
  window.__FDE2E_MINIAPP_HOST_PENDING_BY_CAP__ = hostPendingByCapRef;
  window.__FDE2E_MINIAPP_HOST_SEQ__ = hostSeqRef;
  var hostApi = {
    call: hostCall,
    pushChat: pushChat,
    notify: notify,
    get instanceId() {
      return instanceIdState.value || (typeof window.__FDE2E_INSTANCE_ID__ === "string" ? window.__FDE2E_INSTANCE_ID__ : "");
    },
    get env() {
      var current = computeEnv();
      envState.env = current;
      envState.sig = envSignature(current);
      return { width: current.width, height: current.height, orientation: current.orientation, device: current.device };
    },
    capabilities: HOST_CAPABILITIES.slice()
  };
  try {
    Object.defineProperty(window, "FDE2E_HOST", { value: hostApi, configurable: true, writable: true });
  } catch (error) {
    window.FDE2E_HOST = hostApi;
  }

  function post(message) {
    try {
      if (window.parent && window.parent !== window) window.parent.postMessage(message, "*");
    } catch (error) {
      // 宿主页已关闭：没有可汇报的对象。
    }
  }

  function clean(value, max) {
    var text = String(value === undefined || value === null ? "" : value);
    text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ");
    text = text.replace(/[ \t\r\n]+/g, " ").trim();
    if (text.length > max) text = text.slice(0, Math.max(0, max - 1)) + "…";
    return text;
  }

  function safeJson(value, depth, seen) {
    if (depth < 0) return null;
    var type = typeof value;
    if (type === "string") return clean(value, 300);
    if (type === "number" || type === "boolean" || value === null) return value;
    if (type !== "object") return null;
    if (seen.indexOf(value) >= 0) return null;
    seen.push(value);
    try {
      if (Array.isArray(value)) {
        var list = [];
        for (var i = 0; i < value.length && i < 32; i += 1) list.push(safeJson(value[i], depth - 1, seen));
        return list;
      }
      var out = {};
      var keys = Object.keys(value);
      for (var k = 0; k < keys.length && k < 32; k += 1) {
        var key = clean(keys[k], 48);
        if (key !== "") out[key] = safeJson(value[keys[k]], depth - 1, seen);
      }
      return out;
    } catch (error) {
      return null;
    } finally {
      seen.pop();
    }
  }

  function cssPath(element) {
    if (!element || element.nodeType !== 1) return "";
    if (element.id) {
      var id = String(element.id);
      if (/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(id)) return "#" + id;
    }
    var testId = element.getAttribute && element.getAttribute("data-testid");
    if (testId) return '[data-testid="' + String(testId).replace(/["\\]/g, "\\$&") + '"]';
    var parts = [];
    var node = element;
    while (node && node.nodeType === 1 && node !== document.body && parts.length < 6) {
      var tag = node.tagName.toLowerCase();
      var parent = node.parentElement;
      if (!parent) { parts.unshift(tag); break; }
      var index = 1;
      var sibling = node;
      while ((sibling = sibling.previousElementSibling)) {
        if (sibling.tagName === node.tagName) index += 1;
      }
      parts.unshift(tag + ":nth-of-type(" + index + ")");
      node = parent;
    }
    return parts.join(" > ");
  }

  function isVisible(element) {
    if (!element || !element.getBoundingClientRect) return false;
    var rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    try {
      var style = window.getComputedStyle(element);
      if (style.display === "none" || style.visibility === "hidden") return false;
    } catch (error) {
      // 计算样式不可用时按可见处理（rect 已判断）。
    }
    return true;
  }

  function elementText(element) {
    if (!element) return "";
    var text = element.innerText;
    if (typeof text !== "string") text = element.textContent;
    return clean(text, 80);
  }

  function describe(element) {
    if (!element) return null;
    var rect = element.getBoundingClientRect();
    var tag = element.tagName ? element.tagName.toLowerCase() : "";
    var role = element.getAttribute ? element.getAttribute("role") || "" : "";
    if (role === "" && tag === "a") role = "link";
    if (role === "" && tag === "button") role = "button";
    var out = {
      tag: tag,
      role: role,
      text: elementText(element),
      selector: cssPath(element),
      x: Math.round(rect.left + rect.width / 2),
      y: Math.round(rect.top + rect.height / 2),
      width: Math.round(rect.width),
      height: Math.round(rect.height)
    };
    if (element.disabled === true) out.disabled = true;
    if (element.type) out.type = clean(element.type, 24);
    if (typeof element.checked === "boolean") out.checked = element.checked;
    if (typeof element.value === "string" && element.value !== "" && element.type !== "password") {
      out.value = clean(element.value, 120);
    }
    var placeholder = element.getAttribute ? element.getAttribute("placeholder") : "";
    if (placeholder) out.placeholder = clean(placeholder, 80);
    var name = element.getAttribute ? element.getAttribute("name") || element.getAttribute("aria-label") : "";
    if (name) out.name = clean(name, 80);
    return out;
  }

  function collectInteractive() {
    var nodes;
    try {
      nodes = document.querySelectorAll(INTERACTIVE);
    } catch (error) {
      nodes = [];
    }
    var out = [];
    var seen = [];
    for (var i = 0; i < nodes.length && out.length < MAX_ELEMENTS; i += 1) {
      var node = nodes[i];
      if (!isVisible(node)) continue;
      var item = describe(node);
      if (item === null) continue;
      var key = item.selector + "|" + item.text;
      if (seen.indexOf(key) >= 0) continue;
      seen.push(key);
      out.push(item);
    }
    return out;
  }

  function scrollState() {
    var doc = document.documentElement;
    var body = document.body;
    return {
      x: Math.round(window.scrollX || window.pageXOffset || 0),
      y: Math.round(window.scrollY || window.pageYOffset || 0),
      height: Math.max(doc ? doc.scrollHeight : 0, body ? body.scrollHeight : 0),
      width: Math.max(doc ? doc.scrollWidth : 0, body ? body.scrollWidth : 0),
      viewportWidth: Math.round(window.innerWidth || 0),
      viewportHeight: Math.round(window.innerHeight || 0)
    };
  }

  function game() {
    var candidate = window.FDE2E_APP || window.FDE2E_GAME;
    if (!candidate || typeof candidate !== "object") return null;
    if (typeof candidate.apply !== "function") return null;
    return candidate;
  }

  function gameActions() {
    var api = game();
    if (api === null || typeof api.listActions !== "function") return [];
    var raw;
    try {
      raw = api.listActions();
    } catch (error) {
      return [];
    }
    if (!Array.isArray(raw)) return [];
    var out = [];
    for (var i = 0; i < raw.length && out.length < MAX_ACTION_NAMES; i += 1) {
      var entry = raw[i];
      var name = typeof entry === "string" ? entry : entry && typeof entry.name === "string" ? entry.name : "";
      if (!ACTION_PATTERN.test(name)) continue;
      var description = entry && typeof entry.description === "string" ? clean(entry.description, 160) : "";
      var title = entry && typeof entry.title === "string" ? clean(entry.title, 40) : "";
      var shortDescription = entry && typeof entry.shortDescription === "string" ? clean(entry.shortDescription, 120) : "";
      var item = { name: name, description: description };
      if (title !== "") item.title = title;
      if (shortDescription !== "") item.shortDescription = shortDescription;
      out.push(item);
    }
    return out;
  }

  function gameState() {
    var api = game();
    if (api === null || typeof api.getState !== "function") return null;
    try {
      return safeJson(api.getState(), 4, []);
    } catch (error) {
      return null;
    }
  }

  function snapshot(args) {
    var body = document.body;
    var text = body ? (typeof body.innerText === "string" ? body.innerText : body.textContent) : "";
    var element = document.activeElement && document.activeElement !== body ? describe(document.activeElement) : null;
    var result = {
      title: clean(document.title, 200),
      text: clean(text, MAX_TEXT),
      scroll: scrollState(),
      interactive: collectInteractive(),
      focused: element,
      semantic: false
    };
    if (game() !== null) {
      result.semantic = true;
      result.actions = gameActions();
      result.state = gameState();
    }
    return result;
  }

  function resolveTarget(args) {
    if (args && typeof args.selector === "string" && args.selector !== "") {
      try {
        var found = document.querySelector(args.selector);
        if (found) return found;
      } catch (error) {
        throw new Error("INVALID_SELECTOR");
      }
      throw new Error("TARGET_NOT_FOUND");
    }
    if (args && typeof args.text === "string" && args.text !== "") {
      var wanted = args.text;
      var nodes = document.querySelectorAll(INTERACTIVE);
      var match = null;
      for (var i = 0; i < nodes.length; i += 1) {
        var node = nodes[i];
        if (!isVisible(node)) continue;
        var text = elementText(node);
        if (text !== "" && text.indexOf(wanted) >= 0) {
          if (match === null || text.length < elementText(match).length) match = node;
        }
      }
      if (match) return match;
      throw new Error("TARGET_NOT_FOUND");
    }
    var x = Number(args && args.x);
    var y = Number(args && args.y);
    if (isFinite(x) && isFinite(y)) {
      var hit = document.elementFromPoint(x, y);
      if (hit) return hit;
      throw new Error("TARGET_NOT_FOUND");
    }
    throw new Error("TARGET_REQUIRED");
  }

  function mouseEvent(type, x, y, buttons) {
    var init = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: x,
      clientY: y,
      screenX: x,
      screenY: y,
      button: 0,
      buttons: buttons
    };
    try {
      return new PointerEvent(type, {
        bubbles: init.bubbles,
        cancelable: init.cancelable,
        composed: true,
        pointerId: 1,
        pointerType: "mouse",
        isPrimary: true,
        clientX: x,
        clientY: y,
        button: 0,
        buttons: buttons
      });
    } catch (error) {
      return new MouseEvent(type, init);
    }
  }

  function activate(element, x, y) {
    if (element.scrollIntoView) {
      try {
        element.scrollIntoView({ block: "center", inline: "center" });
      } catch (error) {
        element.scrollIntoView();
      }
    }
    var rect = element.getBoundingClientRect();
    var px = typeof x === "number" ? x : Math.round(rect.left + rect.width / 2);
    var py = typeof y === "number" ? y : Math.round(rect.top + rect.height / 2);
    var sequence = [
      ["pointerover", 0],
      ["pointerenter", 0],
      ["pointerdown", 1],
      ["mousedown", 1],
      ["pointerup", 0],
      ["mouseup", 0]
    ];
    for (var i = 0; i < sequence.length; i += 1) {
      var event = mouseEvent(sequence[i][0], px, py, sequence[i][1]);
      if (sequence[i][0].indexOf("pointer") === 0 && event.type === "MouseEvent") {
        continue;
      }
      try {
        element.dispatchEvent(event);
      } catch (error) {
        // 单个事件失败不阻断后续事件。
      }
    }
    try {
      if (typeof element.focus === "function") element.focus({ preventScroll: true });
    } catch (error) {
      // 不可聚焦元素（div）忽略。
    }
    try {
      if (typeof element.click === "function") element.click();
      else element.dispatchEvent(mouseEvent("click", px, py, 0));
    } catch (error) {
      try {
        element.dispatchEvent(mouseEvent("click", px, py, 0));
      } catch (ignored) {
        // 目标已从 DOM 移除。
      }
    }
    return { selector: cssPath(element), tag: element.tagName ? element.tagName.toLowerCase() : "", x: px, y: py };
  }

  function setValue(element, value, clear) {
    var tag = element.tagName ? element.tagName.toLowerCase() : "";
    if (tag === "select") {
      element.value = value;
      return;
    }
    if (element.isContentEditable) {
      element.textContent = clear === false ? (element.textContent || "") + value : value;
      return;
    }
    var next = clear === false ? String(element.value || "") + value : value;
    var proto = tag === "textarea" ? window.HTMLTextAreaElement && HTMLTextAreaElement.prototype : window.HTMLInputElement && HTMLInputElement.prototype;
    var descriptor = proto ? Object.getOwnPropertyDescriptor(proto, "value") : null;
    if (descriptor && typeof descriptor.set === "function") descriptor.set.call(element, next);
    else element.value = next;
  }

  function fireInput(element, text) {
    try {
      element.dispatchEvent(new InputEvent("input", { bubbles: true, cancelable: true, data: text, inputType: "insertText" }));
    } catch (error) {
      element.dispatchEvent(new Event("input", { bubbles: true, cancelable: true }));
    }
    element.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function typeText(args) {
    var element = resolveTarget(args);
    if (element.disabled === true) throw new Error("TARGET_DISABLED");
    var text = clean(args.text, 2000);
    try {
      element.focus({ preventScroll: true });
    } catch (error) {
      element.focus();
    }
    setValue(element, text, args.clear !== false);
    fireInput(element, text);
    if (args.submit === true) submitForm(element);
    return { selector: cssPath(element), length: text.length };
  }

  function submitForm(element) {
    var form = element.form || (element.closest ? element.closest("form") : null);
    if (!form) return false;
    try {
      if (typeof form.requestSubmit === "function") {
        form.requestSubmit();
      } else {
        form.submit();
      }
      return true;
    } catch (error) {
      return false;
    }
  }

  function keyEvent(type, key, code) {
    var event;
    try {
      event = new KeyboardEvent(type, { bubbles: true, cancelable: true, composed: true, key: key, code: code, view: window });
    } catch (error) {
      event = new Event(type, { bubbles: true, cancelable: true });
    }
    try {
      Object.defineProperty(event, "keyCode", { get: function () { return keyCodeOf(key); } });
      Object.defineProperty(event, "which", { get: function () { return keyCodeOf(key); } });
    } catch (error) {
      // 只读属性无法覆盖时保留标准字段。
    }
    return event;
  }

  function keyCodeOf(key) {
    if (key === "Enter") return 13;
    if (key === "Escape") return 27;
    if (key === "Tab") return 9;
    if (key === "Backspace") return 8;
    if (key === "ArrowUp") return 38;
    if (key === "ArrowDown") return 40;
    if (key === "ArrowLeft") return 37;
    if (key === "ArrowRight") return 39;
    if (key.length === 1) return key.toUpperCase().charCodeAt(0);
    return 0;
  }

  function pressKey(args) {
    var key = clean(args.key, 24);
    if (key === "") throw new Error("KEY_REQUIRED");
    var element = null;
    if (args.selector) {
      element = resolveTarget(args);
    } else {
      element = document.activeElement && document.activeElement !== document.body ? document.activeElement : document.body;
    }
    var code = typeof args.code === "string" && args.code !== "" ? args.code : key.length === 1 ? "Key" + key.toUpperCase() : key;
    try {
      element.focus({ preventScroll: true });
    } catch (error) {
      // body 不可聚焦。
    }
    element.dispatchEvent(keyEvent("keydown", key, code));
    if (key === "Enter" || key.length === 1) element.dispatchEvent(keyEvent("keypress", key, code));
    element.dispatchEvent(keyEvent("keyup", key, code));
    var submitted = key === "Enter" ? submitForm(element) : false;
    return { key: key, selector: element === document.body ? "body" : cssPath(element), submitted: submitted };
  }

  function scrollToTarget(args) {
    if (args && typeof args.selector === "string" && args.selector !== "") {
      var element;
      try {
        element = document.querySelector(args.selector);
      } catch (error) {
        throw new Error("INVALID_SELECTOR");
      }
      if (!element) throw new Error("TARGET_NOT_FOUND");
      var top = typeof args.y === "number" ? args.y : typeof args.x === "number" ? 0 : undefined;
      if (args.to === "bottom") element.scrollTop = element.scrollHeight;
      else if (args.to === "top") element.scrollTop = 0;
      else if (top !== undefined) element.scrollTo({ top: top, left: typeof args.x === "number" ? args.x : 0, behavior: "auto" });
      return { selector: cssPath(element), scrollTop: Math.round(element.scrollTop), scrollHeight: element.scrollHeight };
    }
    if (args && args.to === "bottom") window.scrollTo(0, Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0));
    else if (args && args.to === "top") window.scrollTo(0, 0);
    else window.scrollTo(typeof args.x === "number" ? args.x : window.scrollX || 0, typeof args.y === "number" ? args.y : window.scrollY || 0);
    return scrollState();
  }

  function waitFor(args) {
    var timeout = Math.min(Math.max(Number(args.timeout) || 5000, 100), 10000);
    var started = Date.now();
    var selector = typeof args.selector === "string" && args.selector !== "" ? args.selector : null;
    var text = typeof args.text === "string" && args.text !== "" ? args.text : null;
    var ms = typeof args.ms === "number" ? Math.min(Math.max(args.ms, 0), timeout) : null;
    return new Promise(function (resolve) {
      var timer = null;
      function check() {
        if (selector !== null && document.querySelector(selector)) { done(true); return; }
        if (text !== null && document.body && String(document.body.innerText || "").indexOf(text) >= 0) { done(true); return; }
        if (selector === null && text === null && ms !== null && Date.now() - started >= ms) { done(true); return; }
        if (Date.now() - started >= timeout) { done(false); return; }
        timer = setTimeout(check, 100);
      }
      function done(found) {
        if (timer !== null) clearTimeout(timer);
        resolve({ found: found, elapsedMs: Date.now() - started });
      }
      if (selector === null && text === null) {
        if (ms === null) { resolve({ found: true, elapsedMs: 0 }); return; }
        setTimeout(function () { resolve({ found: true, elapsedMs: Date.now() - started }); }, ms);
        return;
      }
      check();
    });
  }

  function focusTarget(args) {
    var element = resolveTarget(args);
    try {
      element.focus({ preventScroll: false });
    } catch (error) {
      element.focus();
    }
    return { selector: cssPath(element), focused: document.activeElement === element };
  }

  function applyGameAction(name, args) {
    var api = game();
    if (api === null) throw new Error("SEMANTIC_UNAVAILABLE");
    if (!ACTION_PATTERN.test(name)) throw new Error("INVALID_ACTION");
    var value;
    if (typeof api.apply === "function") {
      if (api.apply.length >= 2) value = api.apply(name, args || {});
      else value = api.apply({ action: name, args: args || {} });
    }
    var finish = function (resolved) {
      var result = { ok: true, state: gameState() };
      if (resolved !== undefined && typeof resolved !== "function") result.value = safeJson(resolved, 3, []);
      return result;
    };
    if (value && typeof value.then === "function") {
      return value.then(finish);
    }
    return finish(value);
  }

  function handleTool(data) {
    var requestId = typeof data.requestId === "string" ? data.requestId.slice(0, 64) : "";
    if (requestId === "") return;
    var name = typeof data.name === "string" ? data.name.slice(0, 64) : "";
    var args = data.args && typeof data.args === "object" && !Array.isArray(data.args) ? data.args : {};
    var respond = function (ok, payload) {
      post({ type: RESULT_MESSAGE, requestId: requestId, ok: ok, result: ok ? payload : undefined, error: ok ? undefined : String(payload && payload.message ? payload.message : payload).slice(0, 200) });
    };
    var size = 0;
    try {
      size = JSON.stringify(args).length;
    } catch (error) {
      respond(false, { message: "INVALID_ARGUMENTS" });
      return;
    }
    if (size > MAX_ARGS_CHARS) {
      respond(false, { message: "ARGUMENTS_TOO_LARGE" });
      return;
    }
    if (name.indexOf("app:") === 0) {
      try {
        var actionValue = applyGameAction(name.slice(4), args);
        if (actionValue && typeof actionValue.then === "function") {
          actionValue.then(function (value) { respond(true, value); }, function (error) { respond(false, error); });
        } else {
          respond(true, actionValue);
        }
      } catch (error) {
        respond(false, error);
      }
      return;
    }
    try {
      if (name === "html_snapshot") respond(true, snapshot(args));
      else if (name === "html_click") {
        var target = resolveTarget(args);
        if (target.disabled === true) throw new Error("TARGET_DISABLED");
        respond(true, activate(target, typeof args.x === "number" ? args.x : undefined, typeof args.y === "number" ? args.y : undefined));
      } else if (name === "html_type") respond(true, typeText(args));
      else if (name === "html_key") respond(true, pressKey(args));
      else if (name === "html_scroll") respond(true, scrollToTarget(args));
      else if (name === "html_focus") respond(true, focusTarget(args));
      else if (name === "html_wait") {
        waitFor(args).then(function (value) { respond(true, value); }, function (error) { respond(false, error); });
        return;
      } else respond(false, { message: "UNKNOWN_TOOL" });
    } catch (error) {
      respond(false, error);
    }
  }

  function handleHostResult(data) {
    var requestId = typeof data.requestId === "string" ? data.requestId.slice(0, 64) : "";
    if (requestId === "") return;
    var hostPending = window.__FDE2E_MINIAPP_HOST_PENDING__;
    var hostPendingByCap = window.__FDE2E_MINIAPP_HOST_PENDING_BY_CAP__;
    if (!hostPending || !hostPendingByCap) return;
    var pending = hostPending.value[requestId];
    if (!pending) return;
    delete hostPending.value[requestId];
    clearTimeout(pending.timer);
    hostPendingByCap.value[pending.name] = Math.max(0, (hostPendingByCap.value[pending.name] || 1) - 1);
    if (data.ok === true) {
      var result = data.result && typeof data.result === "object" && !Array.isArray(data.result) ? data.result : { text: "" };
      if (typeof result.text !== "string") result = { text: "" };
      pending.resolve({ text: result.text });
      return;
    }
    var error = typeof data.error === "string" && data.error !== "" ? data.error.slice(0, 200) : "CHAT_FAILED";
    pending.reject(new Error(error));
  }

  window.addEventListener("message", function (event) {
    if (event.source !== window.parent) return;
    var data = event.data;
    if (!data || typeof data !== "object") return;
    if (data.type === TOOL_MESSAGE) { handleTool(data); return; }
    if (data.type === HOST_RESULT_MESSAGE) { handleHostResult(data); return; }
    if (data.type === NOTICE_RESULT_MESSAGE) { handleNoticeResult(data); return; }
    if (data.type === WEBMCP_RESULT_MESSAGE) { handleWebMcpResult(data); return; }
    if (data.type === EVENT_MESSAGE) { handleEvent(data); return; }
    if (data.type === ENV_MESSAGE) { handleHostEnvHint(data); return; }
    if (data.type === IDENTITY_MESSAGE) { handleIdentity(data); return; }
    if (data.type === SCREENSHOT_MESSAGE) { handleScreenshot(data); }
  });

  var lastAnnounced = "";
  function semanticSignature() {
    var actions = gameActions();
    var state = gameState();
    var text;
    try { text = JSON.stringify({ actions: actions, state: state }); } catch (error) { text = ""; }
    return text;
  }
  function announce(kind) {
    var actions = gameActions();
    var state = gameState();
    try { lastAnnounced = JSON.stringify({ actions: actions, state: state }); } catch (error) { /* ignore */ }
    // docId：每次文档执行一个唯一值（旧文档迟到的 ready 携带旧 docId，宿主据此忽略）
    post({ type: kind, version: VERSION, title: clean(document.title, 120), actions: actions, state: state, docId: DOC_ID });
  }
  function announceSemanticIfChanged() {
    if (game() === null) return;
    var next = semanticSignature();
    if (next === "" || next === lastAnnounced) return;
    lastAnnounced = next;
    post({ type: SEMANTIC_MESSAGE, version: VERSION, actions: gameActions(), state: gameState() });
  }

  try {
    Object.defineProperty(window, "fde2eAnnounceSemantic", { value: announceSemanticIfChanged, configurable: true, writable: true });
  } catch (error) {
    window.fde2eAnnounceSemantic = announceSemanticIfChanged;
  }

  function announceWhenReady() {
    var start = function () {
      updateEnv(true);
      announce(READY_MESSAGE);
      setTimeout(function () { announceSemanticIfChanged(); }, 1200);
      setTimeout(function () { announceSemanticIfChanged(); }, 2600);
      if (typeof setInterval === "function") setInterval(announceSemanticIfChanged, 900);
    };
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", start);
      return;
    }
    start();
  }

  announceWhenReady();
})();`.replace('__FDE2E_RUNTIME_VERSION__', String(MINIAPP_RUNTIME_VERSION))
