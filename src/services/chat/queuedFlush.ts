/**
 * 内核接管后的排队发送 flush（内核未就绪时壳阶段排队的快照）：
 * 1) 先等待运行时配置（bootstrapRuntime → reloadRuntimeConfig，有界超时）；
 * 2) 配置未就绪（Hive 未登录 gate / 专属 Key 未绑定 / 本地无 Key / bootstrap 失败/超时）：
 *    不 take 队列，直接把仍留在 bootState.pendingSends 的快照回填草稿 + toast（不静默丢失）；
 * 3) 配置就绪后才 takePendingSends()，按 FIFO 逐条 sendQueuedMessage；
 * 4) 同一目标（含连续新对话落到同一新会话）先等上一条回复流结束再提交，避免第二条因流式占用被拒回填；
 *    单条失败仍由 sendQueuedMessage 回填草稿 + toast（其余继续）。
 */
import { useRuntimeConfig } from '../config.js'
import { sendQueuedMessage, useChatStore } from './store.js'
import { flushDrafts } from './drafts.js'
import { translate } from '../../i18n/index.js'
import { showToast } from '../../components/base/toastState.js'
import {
  restorePendingSendsToDrafts,
  takePendingSends,
  useBootState,
} from '../../boot/bootState.js'

export type FlushQueuedSendsOptions = {
  /** 等运行时配置就绪的上限（ms），默认 10s（bootstrap 失败/挂起/慢网按未就绪回填草稿） */
  configWaitTimeoutMs?: number
  /** 同一目标等上一条排队消息回复流结束的上限（ms），默认 120s */
  streamIdleTimeoutMs?: number
}

export type FlushQueuedSendsResult = {
  restored: number
  sent: number
  failed: number
}

const DEFAULT_CONFIG_WAIT_TIMEOUT_MS = 10_000
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 120_000

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** 等 bootstrapRuntime + 运行时配置就绪（有界）。bootstrap 失败/超时/ready 未置位均返回 false。 */
export const waitForRuntimeReady = async (
  bootstrapRuntime: () => Promise<unknown>,
  timeoutMs: number
): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs
  let timer: ReturnType<typeof setTimeout> | undefined
  let bootstrapSettled = false
  try {
    await Promise.race([
      bootstrapRuntime().then(
        () => {
          bootstrapSettled = true
        },
        () => {
          bootstrapSettled = false
        }
      ),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer)
    }
  }
  if (!bootstrapSettled) {
    return false
  }
  while (!useRuntimeConfig.getState().ready && Date.now() < deadline) {
    await sleep(25)
  }
  return useRuntimeConfig.getState().ready
}

/** 同一会话等上一条回复流结束（流式控制器移除或会话已不存在）；超时返回 false。 */
const waitForSessionIdle = async (sessionId: string, timeoutMs: number): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const state = useChatStore.getState()
    if (!Object.hasOwn(state.streaming, sessionId)) {
      return true
    }
    if (!state.sessions.some((session) => session.id === sessionId)) {
      return true
    }
    if (Date.now() >= deadline) {
      return false
    }
    await sleep(20)
  }
}

export const flushQueuedSendsCore = async (
  bootstrapRuntime: () => Promise<unknown>,
  options: FlushQueuedSendsOptions = {}
): Promise<FlushQueuedSendsResult> => {
  if (useBootState.getState().pendingSends.length === 0) {
    return { restored: 0, sent: 0, failed: 0 }
  }
  const configWaitTimeoutMs = options.configWaitTimeoutMs ?? DEFAULT_CONFIG_WAIT_TIMEOUT_MS
  const streamIdleTimeoutMs = options.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS
  // 先等运行时配置；未就绪前不 take 队列。
  const runtimeReady = await waitForRuntimeReady(bootstrapRuntime, configWaitTimeoutMs)
  const config = useRuntimeConfig.getState().config
  if (!runtimeReady || !config) {
    // 未登录 Hive gate / 无 Key / bootstrap 失败或超时：队列完整保留到此处才回填草稿 + toast。
    const count = useBootState.getState().pendingSends.length
    restorePendingSendsToDrafts()
    showToast(translate('bootQueuedSendRestored'))
    await flushDrafts()
    return { restored: count, sent: 0, failed: 0 }
  }
  const pending = takePendingSends()
  if (pending.length === 0) {
    return { restored: 0, sent: 0, failed: 0 }
  }
  let sent = 0
  let failed = 0
  // 连续「新对话」排队落到首个新建的会话（同一目标 FIFO 顺序提交）。
  let chainedNewSessionId: string | null = null
  for (const send of pending) {
    let target = send.targetSessionId
    if (target === null && chainedNewSessionId !== null) {
      target = chainedNewSessionId
    }
    if (target !== null) {
      // 同一目标仍有回复在流式生成（含上一条排队消息刚发起）：等其结束再提交，避免被“流式占用”拒绝回填。
      await waitForSessionIdle(target, streamIdleTimeoutMs)
    }
    const beforeIds: Set<string> | null =
      target === null
        ? new Set<string>(useChatStore.getState().sessions.map((session) => session.id))
        : null
    const ok = await sendQueuedMessage(target, { text: send.text, files: send.files })
    if (!ok) {
      failed += 1
      continue
    }
    sent += 1
    if (target === null) {
      const createdId = useChatStore.getState().activeId
      if (createdId !== null && beforeIds !== null && !beforeIds.has(createdId)) {
        chainedNewSessionId = createdId
      }
    }
  }
  await flushDrafts()
  return { restored: 0, sent, failed }
}
