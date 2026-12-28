import { useEffect } from 'react'
import { useTranslate } from '../i18n/index.js'
import { useSettings } from '../services/settings.js'
import { useIsMobile, useMobileViewport, usePreventPageScroll } from './viewport.js'
import {
  bindChatPersistence,
  bindMiniAppPushChat,
  initChat,
  retrySaveSessions,
  selectSession,
  useChatStore,
} from '../services/chat/store.js'
import { HIVE_ENABLED, initRuntimeConfig, useRuntimeConfig } from '../services/config.js'
import { setMiniAppPanelOpen, useMiniApp } from '../services/miniapp/host.js'
import { SearchPanel } from '../components/search/SearchPanel.js'
import { closeSearchPanel } from '../components/search/searchPanelState.js'
import { SessionView } from '../components/session/SessionView.js'
import { MobileHeader } from '../components/session/MobileHeader.js'
import { Welcome } from '../components/session/Welcome.js'
import { ensureApiKey } from '../components/settings/settingsDialogState.js'
import { SettingsDialog } from '../components/settings/SettingsDialog.js'
import { HiveLoginDialog } from '../components/auth/HiveLoginDialog.js'
import { HiveAccountDialog } from '../components/auth/HiveAccountDialog.js'
import { MiniAppPanel } from '../components/miniapp/MiniAppPanel.js'
import { Toast } from '../components/base/Toast.js'
import { BrandMark } from '../components/base/BrandMark.js'
import { Tooltip } from '../components/base/Tooltip.js'
import { Button } from '../components/base/Button.js'
import { CollapsedSider } from '../components/sider/CollapsedSider.js'
import { closeMobileSider } from '../components/sider/mobileSiderState.js'
import { MobileSider, Sider } from '../components/sider/Sider.js'
import styles from './App.module.css'

export const App = () => {
  const t = useTranslate()
  const isMobile = useIsMobile()
  const locale = useSettings((state) => state.locale)
  // 移动端侧边栏以独立抽屉管理开合状态
  const siderCollapsed = useSettings((state) => state.siderCollapsed) && !isMobile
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

  usePreventPageScroll(isMobile)

  useEffect(() => {
    document.documentElement.lang = locale
  }, [locale])

  useEffect(bindChatPersistence, [])
  useEffect(bindMiniAppPushChat, [])

  // 搜索结果面板只属于当前会话
  useEffect(closeSearchPanel, [activeId])
  // 移动端选中会话、切换布局后收起抽屉
  useEffect(closeMobileSider, [activeId, isMobile])

  useEffect(() => {
    void initChat()
    void initRuntimeConfig()
  }, [])

  // 本地模式（未启用 Hive）下配置就绪且无 Key 时，引导填写本地 Key；
  // Hive 模式下由欢迎页登录引导（HiveLoginGate）或侧栏账号按钮处理。
  useEffect(() => {
    if (!HIVE_ENABLED && runtimeReady && !config) {
      ensureApiKey()
    }
  }, [runtimeReady, config])

  return (
    <>
      <div ref={frameRef} className={styles.frame}>
        {isMobile ? <MobileSider /> : siderCollapsed ? null : <Sider />}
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
          <div className={styles.content}>
            <div className={styles.chatColumn}>
              {siderCollapsed ? <CollapsedSider /> : null}
              {!ready || (activeId !== null && !session) ? (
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
              ) : session ? (
                <SessionView
                  session={session}
                  streaming={streaming}
                  siderCollapsed={siderCollapsed}
                />
              ) : (
                <Welcome />
              )}
              {!panelOpen ? (
                <div className={styles.miniAppLauncher}>
                  <Tooltip content={t('miniAppButton')} placement="bottom">
                    <button
                      type="button"
                      className={styles.miniAppButton}
                      aria-label={t('miniAppButton')}
                      onClick={() => setMiniAppPanelOpen(true)}
                    >
                      <BrandMark className={styles.miniAppLogo} />
                    </button>
                  </Tooltip>
                </div>
              ) : null}
            </div>
            <MiniAppPanel />
          </div>
        </main>
        <SearchPanel />
      </div>
      <SettingsDialog />
      <HiveLoginDialog />
      <HiveAccountDialog />
      <Toast />
    </>
  )
}
