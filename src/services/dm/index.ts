/**
 * DM 服务层公开 API 汇总（供 UI 子代理与工具层使用）：
 * - contacts：联系人目录 + 账号链接二维码 + 在线握手（IndexedDB fde2e-dm:<ownerAccountId>.contacts）
 * - service：发送/接收/状态机/日志链验证/重试/已读/编辑/删除/撤回/锁定 inbox
 * - store：zustand useDmStore（供 UI 订阅）
 * - api：仅常量（message-keys / dm relay / dm online 旧端点已删除）
 */
export {
  addContact,
  acceptHandshake,
  buildAccountAddLink,
  encodeContactQr,
  getContact,
  getOwnContactCard,
  initContactHandshake,
  isValidContactKeys,
  listContacts,
  parseContactLink,
  parseContactQr,
  refreshContacts,
  rejectHandshake,
  removeContact,
  type ContactAddLink,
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
  resolveContactKeys,
  retryMessage,
  sendMiniAppMessage,
  sendTextMessage,
  stopDmService,
  type ContactKeys,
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
export { DM_MAX_FRAME_BYTES, DM_SAFE_FRAME_BYTES } from './api.js'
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
export { handleContactFrame, listPendingHandshakes } from './handshake.js'
export { DmError, dmErrorMessage } from './errors.js'
export { addRelayListener, setRelayListener, type RelayListener } from '../comm/index.js'
export type {
  ContactAcceptFrame,
  ContactHelloFrame,
  ContactQrPayload,
  ContactRejectFrame,
  DmContact,
  DmFrame,
  DmFrameType,
  DmHandshakeRecord,
  DmInboxItem,
  DmLogSummary,
  DmMessage,
  DmMessageState,
  DmMessageType,
  DmMiniAppAttachment,
  DmThread,
  StoredDmLog,
} from './types.js'
