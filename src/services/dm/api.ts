/**
 * DM 常量（零存储通讯 v1）：
 * 旧的 `/api/chat/message-keys*`、`/api/chat/dm/relay`、`/api/chat/dm/online` HTTP 端点已全部删除；
 * 中继改走 `services/comm` 的单 WebSocket（`sendRelay`），联系人握手走 relay 的 contact.* 帧。
 */
/** 服务端契约：frame 紧凑 JSON ≤ 6MB */
export const DM_MAX_FRAME_BYTES = 6 * 1024 * 1024
/** 客户端更保守的 frame 上限（防止 JSON 封装/转义放大；与 dm 信封 5.5MB 上限配合） */
export const DM_SAFE_FRAME_BYTES = Math.floor(5.5 * 1024 * 1024)
