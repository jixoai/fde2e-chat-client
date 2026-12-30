/**
 * DM 服务层公开 API 汇总（供 UI 子代理与工具层使用）：
 * - contacts：联系人目录 + 身份二维码（IndexedDB fde2e-dm:<ownerAccountId>.contacts，服务端不存关系）
 * - service：发送/接收/状态机/日志链验证/重试/已读/编辑/删除/撤回/锁定 inbox
 * - store：zustand useDmStore（供 UI 订阅）
 * - api：message-keys 与 dm relay/online HTTP 端点
 */
export {
  addContact,
  encodeContactQr,
  getContact,
  getOwnContactCard,
  isValidContactKeys,
  listContacts,
  parseContactQr,
  refreshContacts,
  removeContact,
  type OwnContactCard,
} from './contacts.js'
export {
  DM_ACK_TIMEOUT_MS,
  deleteMessage,
  editMessage,
  flushPendingStatusLogs,
  getDmOwnAccountId,
  getMessageStatus,
  getMessages,
  getUnreadTotal,
  isFailedAckConfirmedUndelivered,
  handleDmRelayEvent,
  initDmService,
  isContactOnline,
  isDmServiceInitialized,
  listThreadSummaries,
  listThreads,
  markThreadRead,
  processPendingInbox,
  recallMessage,
  retryMessage,
  sendMiniAppMessage,
  sendTextMessage,
  stopDmService,
  type DmMessageStatus,
  type DmSendResult,
  type DmThreadSummary,
} from './service.js'
export {
  dmGetState,
  dmPatchState,
  dmResetState,
  dmSetError,
  refreshDmStore,
  refreshThreadMessages,
  setActiveContact,
  useDmStore,
  type DmState,
} from './store.js'
export {
  DM_MAX_FRAME_BYTES,
  DM_MAX_RELAY_BODY_BYTES,
  DM_SAFE_FRAME_BYTES,
  MESSAGE_KEY_ALGORITHM,
  dmOnline,
  getMessageKey,
  isKeyNotRegisteredError,
  isRateLimitedError,
  registerMessageKey,
  relayDm,
  rotateMessageKey,
  type DmOnlineResponse,
  type DmRelayRequest,
  type DmRelayResponse,
  type MessageKeyEntry,
  type MessageKeyMutationBody,
  type MessageKeyUploadRequest,
} from './api.js'
export {
  DM_DB_NAME,
  DM_DB_VERSION,
  dmOwnerAccountId,
  getDmDB,
  resetDmDbConnection,
} from './dmDb.js'
export {
  CONTACTS_TOOL_NAMES,
  DM_TOOL_NAMES,
  createDmTools,
  registerDmTools,
} from './tools.js'
export { DmError, dmErrorMessage } from './errors.js'
export {
  hasDmRelayListener,
  setDmRelayListener,
  dispatchDmRelay,
  type DmRelayListener,
} from './relayBus.js'
export type {
  ContactCard,
  ContactQrPayload,
  DmContact,
  DmFrame,
  DmFrameType,
  DmInboxItem,
  DmLogSummary,
  DmMessage,
  DmMessageState,
  DmMessageType,
  DmMiniAppAttachment,
  DmRelayWrapper,
  DmThread,
  StoredDmLog,
} from './types.js'
