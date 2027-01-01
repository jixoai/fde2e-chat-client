import { useEffect, useRef, useState } from 'react'
import { translate, useTranslate } from '../i18n/index.js'
import { useSettings } from '../services/settings.js'
import { useLayoutBreakpoint, useMobileViewport, usePreventPageScroll } from './viewport.js'
import {
  bindChatPersistence,
  bindMiniAppPushChat,
  initChat,
  retrySaveSessions,
  selectSession,
  useChatStore,
} from '../services/chat/store.js'
import {
  HIVE_ENABLED,
  reloadRuntimeConfig,
  scheduleRechargeReturnRefresh,
  useRuntimeConfig,
} from '../services/config.js'
import {
  completeHiveOidcCallbackIfPresent,
  hasHiveOidcCallbackParams,
  hasHiveRechargeReturnParams,
  startHiveOidcLogin,
  takeRechargeBaseline,
  stripHiveRechargeReturnParams,
  type HiveOidcCallbackResult,
} from '../services/hive.js'
import { showToast } from '../components/base/toastState.js'
import { setMiniAppPanelOpen, stopAllMiniApps, useMiniApp } from '../services/miniapp/host.js'
import { resetBackgroundSessions } from '../services/chat/backgroundSessions.js'
import { useBeforeUnloadGuard } from '../services/chat/runningGuard.js'
import { SearchPanel } from '../components/search/SearchPanel.js'
import { closeSearchPanel, useSearchPanel } from '../components/search/searchPanelState.js'
import { SessionView } from '../components/session/SessionView.js'
import { MobileHeader } from '../components/session/MobileHeader.js'
import { Welcome } from '../components/session/Welcome.js'
import { ensureApiKey } from '../components/settings/settingsDialogState.js'
import { SettingsDialog } from '../components/settings/SettingsDialog.js'
import { HiveLoginDialog } from '../components/auth/HiveLoginDialog.js'
import { HiveAccountDialog } from '../components/auth/HiveAccountDialog.js'
import { MiniAppPanel } from '../components/miniapp/MiniAppPanel.js'
import { MiniAppDebug } from '../components/miniapp/MiniAppDebug.js'
import { TradePanel } from '../components/trade/TradePanel.js'
import { TradeDialogs } from '../components/trade/TradeDialogs.js'
import { closeTradePanel, useTradeUiState } from '../components/trade/tradeUiState.js'
import { installAppRouting } from './navigation.js'
import { MessagesPanel } from '../components/dm/MessagesPanel.js'
import { Toast } from '../components/base/Toast.js'
import { Function } from 'kubai-icons-react'
import { Tooltip } from '../components/base/Tooltip.js'
import { Button } from '../components/base/Button.js'
import { CollapsedSider } from '../components/sider/CollapsedSider.js'
import { closeMobileSider } from '../components/sider/mobileSiderState.js'
import { MobileSider, Sider, TabletSider } from '../components/sider/Sider.js'
import styles from './App.module.css'

/**
 * 启动引导（幂等）：先完成 Hive OIDC 回调（若当前 URL 带 code/state），
 * 再初始化/重载运行时配置，确保回跳时登录态已保存、首次配置按登录者解析。
 */
let runtimeBootstrapTask: Promise<HiveOidcCallbackResult> | undefined
export const bootstrapRuntime = (): Promise<HiveOidcCallbackResult> => {
  if (!runtimeBootstrapTask) {
    runtimeBootstrapTask = (async () => {
      const result = await completeHiveOidcCallbackIfPresent()
      // 回调完成后再解析运行时配置：登录成功时按新会话取专属 Key，失败时按未登录态展示登录引导。
      await reloadRuntimeConfig()
      return result
    })()
  }
  return runtimeBootstrapTask
}

export const App = () => {
  const t = useTranslate()
  const breakpoint = useLayoutBreakpoint()
  const isMobile = breakpoint === 'mobile'
  const isTablet = breakpoint === 'tablet'
  const locale = useSettings((state) => state.locale)
  // siderCollapsed 设置仅 desktop 生效；mobile/tablet 侧边栏以抽屉管理开合状态（默认收起）
  const siderCollapsed = useSettings((state) => state.siderCollapsed) && breakpoint === 'desktop'
  const ready = useChatStore((state) => state.ready)
  const initError = useChatStore((state) => state.initError)
  const saveError = useChatStore((state) => Object.values(state.sessionSaveErrors).some(Boolean))
  const importingHistory = useChatStore((state) => state.importingHistory)
  const session = useChatStore((state) =>
    state.activeId !== null && Object.hasOwn(state.sessionCache, state.activeId)
      ? state.sessionCache[state.activeId]
      : undefined
  )
  const sessionLoadError = useChatStore((state) =>
    state.activeId === null ? false : state.sessionLoadErrors[state.activeId] === true
  )
  const frameRef = useMobileViewport(isMobile)
  const streaming = useChatStore((state) =>
    state.activeId === null ? false : Object.hasOwn(state.streaming, state.activeId)
  )
  const activeId = useChatStore((state) => state.activeId)
  const panelOpen = useMiniApp((state) => state.panelOpen)
  const runtimeReady = useRuntimeConfig((state) => state.ready)
  const config = useRuntimeConfig((state) => state.config)
  const loadError = useRuntimeConfig((state) => state.loadError)
  // Hive 模式下未登录/登录失效（配置为空）时，即使当前有历史会话也展示登录引导，
  // 不渲染 SessionView 或输入框（会话失效不回退本地 Key）。
  const showHiveGate = HIVE_ENABLED && runtimeReady && !config
  const [oidcChecking, setOidcChecking] = useState(() => hasHiveOidcCallbackParams())
  const [oidcError, setOidcError] = useState<string | null>(null)
  const [oidcRedirecting, setOidcRedirecting] = useState(false)
  const oidcMountedRef = useRef(true)

  usePreventPageScroll(isMobile)
  // 有流式回复或运行中小程序时 beforeunload 原生离开确认；无运行内容不拦截
  useBeforeUnloadGuard()

  // 内核 App 真正挂载后标记内核阶段（启动壳的 data-boot-phase='shell' 由壳入口设置）。
  useEffect(() => {
    document.documentElement.dataset.bootPhase = 'kernel'
  }, [])

  useEffect(() => {
    document.documentElement.lang = locale
  }, [locale])

  useEffect(bindChatPersistence, [])
  useEffect(bindMiniAppPushChat, [])
  // Hash 路由：状态 ↔ hash 双向同步 + popstate/hashchange 回放（`#/add?u=` 原样保留）
  useEffect(() => installAppRouting(), [])

  // 搜索结果面板只属于当前会话
  useEffect(closeSearchPanel, [activeId])
  // 侧栏切换会话时关闭交易视图（登录/启动恢复 activeId 不算切换：仅比较挂载后的实际变化）
  const previousActiveIdRef = useRef(activeId)
  useEffect(() => {
    if (previousActiveIdRef.current === activeId) {
      return
    }
    previousActiveIdRef.current = activeId
    if (useTradeUiState.getState().panelOpen) {
      closeTradePanel()
    }
  }, [activeId])
  // 打开搜索结果面板时关闭交易视图（面板层级 700 低于交易视图，避免被遮盖）
  const searchEntry = useSearchPanel((state) => state.entry)
  useEffect(() => {
    if (searchEntry !== null && useTradeUiState.getState().panelOpen) {
      closeTradePanel()
    }
  }, [searchEntry])
  // 回到 Hive 登录引导时收起小程序面板、停止运行实例并重置后台运行集合，避免未登录状态下残留在右侧
  useEffect(() => {
    if (showHiveGate) {
      setMiniAppPanelOpen(false)
      stopAllMiniApps()
      resetBackgroundSessions()
    }
  }, [showHiveGate])
  // 选中会话、切换布局后收起抽屉（mobile/tablet 共用）
  useEffect(closeMobileSider, [activeId, breakpoint])

  useEffect(() => {
    void initChat()
    oidcMountedRef.current = true
    const fromCheckout = hasHiveRechargeReturnParams()
    if (fromCheckout) {
      stripHiveRechargeReturnParams()
    }
    const bootstrapTask = bootstrapRuntime()
      .then((result) => {
        if (!oidcMountedRef.current || !result.handled) {
          return
        }
        if (result.error) {
          setOidcError(result.error)
        }
        setOidcChecking(false)
      })
      .catch((error: unknown) => {
        if (!oidcMountedRef.current) {
          return
        }
        setOidcError(error instanceof Error ? error.message : String(error))
        setOidcChecking(false)
      })
    let checkoutRefresh: { cancel: () => void } | null = null
    if (fromCheckout) {
      // 从 PAY 收银台回跳：先等 bootstrap/reloadRuntimeConfig 完成（避免并发刷新竞态），
      // 再提示并启动退避补刷新：入账可能晚于回跳且页面重载后 SSE 不补发历史事件。
      void bootstrapTask.then(() => {
        if (!oidcMountedRef.current) {
          return
        }
        showToast(translate('hiveRechargeReturnSuccess'))
        const baseline = takeRechargeBaseline()
        checkoutRefresh = scheduleRechargeReturnRefresh({
          ...(baseline !== null ? { baselineBalance: baseline } : {}),
          onCredited: (balance) => {
            showToast(translate('hiveRechargeReturnRefreshed', { balance: String(balance) }))
          },
        })
      })
    }
    return () => {
      oidcMountedRef.current = false
      checkoutRefresh?.cancel()
    }
  }, [])

  const retryHiveLogin = async () => {
    if (oidcRedirecting) {
      return
    }
    setOidcRedirecting(true)
    try {
      await startHiveOidcLogin()
    } catch (error) {
      setOidcError(error instanceof Error ? error.message : String(error))
      setOidcRedirecting(false)
    }
  }

  // 本地模式（未启用 Hive）下配置就绪且无 Key 时，引导填写本地 Key；
  // Hive 模式下由欢迎页登录引导（HiveLoginGate）或侧栏账号按钮处理。
  useEffect(() => {
    if (!HIVE_ENABLED && runtimeReady && !config) {
      ensureApiKey()
    }
  }, [runtimeReady, config])

  return (
    <>
      <div ref={frameRef} className={styles.frame} data-boot-app="1">
        {isMobile ? (
          <MobileSider />
        ) : isTablet ? (
          <TabletSider />
        ) : siderCollapsed ? null : (
          <Sider />
        )}
        <main className={styles.main}>
          {saveError ? (
            <div className={styles.saveError} role="alert">
              <span>{t('sessionSaveFailed')}</span>
              <Button
                variant="outlined"
                size="s"
                disabled={importingHistory}
                onClick={retrySaveSessions}
              >
                {t('retry')}
              </Button>
            </div>
          ) : null}
          {loadError ? (
            <div className={styles.saveError} role="alert">
              <span>{t('runtimeConfigLoadFailed', { message: loadError })}</span>
              <Button variant="outlined" size="s" onClick={() => void reloadRuntimeConfig()}>
                {t('retry')}
              </Button>
            </div>
          ) : null}
          {oidcError ? (
            <div className={styles.saveError} role="alert">
              <span>{t('hiveOidcCallbackFailed', { message: oidcError })}</span>
              <Button
                variant="outlined"
                size="s"
                disabled={oidcRedirecting}
                onClick={() => void retryHiveLogin()}
              >
                {oidcRedirecting ? t('hiveLoggingIn') : t('hiveLoginAction')}
              </Button>
              <Button
                variant="outlined"
                size="s"
                disabled={oidcRedirecting}
                onClick={() => setOidcError(null)}
              >
                {t('close')}
              </Button>
            </div>
          ) : null}
          <div className={styles.content}>
            <div className={styles.chatColumn} data-testid="app-chat-column">
              {siderCollapsed ? <CollapsedSider /> : null}
              {oidcChecking ? (
                <div className={styles.loadingView}>
                  {isMobile ? <MobileHeader /> : null}
                  <div className={styles.loadingState} role="status" aria-live="polite">
                    <span>{t('hiveOidcExchanging')}</span>
                  </div>
                </div>
              ) : !ready || (activeId !== null && !session) ? (
                <div className={styles.loadingView}>
                  {isMobile ? <MobileHeader /> : null}
                  <div className={styles.loadingState} role="status" aria-live="polite">
                    <span>
                      {(!ready ? initError : sessionLoadError)
                        ? t(!ready ? 'sessionListLoadFailed' : 'sessionLoadFailed')
                        : t('sessionLoading')}
                    </span>
                    {(!ready ? initError : sessionLoadError) ? (
                      <Button
                        variant="outlined"
                        size="m"
                        onClick={() => {
                          if (!ready) {
                            void initChat()
                          } else if (activeId !== null) {
                            selectSession(activeId)
                          }
                        }}
                      >
                        {t('retry')}
                      </Button>
                    ) : null}
                  </div>
                </div>
              ) : session && !showHiveGate ? (
                <SessionView
                  session={session}
                  streaming={streaming}
                  siderCollapsed={siderCollapsed}
                />
              ) : (
                <Welcome />
              )}
              {!panelOpen && !showHiveGate ? (
                <div className={styles.miniAppLauncher}>
                  <Tooltip content={t('miniAppButton')} placement="bottom">
                    <button
                      type="button"
                      className={styles.miniAppButton}
                      data-testid="miniapp-launcher"
                      aria-label={t('miniAppButton')}
                      onClick={() => setMiniAppPanelOpen(true)}
                    >
                      <Function size={32} color="#EC4899" className={styles.miniAppLogo} />
                    </button>
                  </Tooltip>
                </div>
              ) : null}
            </div>
            <MiniAppPanel />
            <TradePanel />
          </div>
        </main>
        <SearchPanel />
      </div>
      <SettingsDialog />
      <HiveLoginDialog />
      <HiveAccountDialog />
      <MiniAppDebug />
      <TradeDialogs />
      <MessagesPanel />
      <Toast />
    </>
  )
}
