import { useEffect } from 'react'
import { useTranslate } from '../i18n/index.js'
import { useSettings } from '../services/settings.js'
import { useIsMobile, useMobileViewport, usePreventPageScroll } from './viewport.js'
import {
  bindChatPersistence,
  initChat,
  retrySaveSessions,
  selectSession,
  useChatStore,
} from '../services/chat/store.js'
import { initializeAuth, refreshAuth, useAuth } from '../services/auth.js'
import { loadCapabilities, useCapabilities } from '../services/capabilities.js'
import { SearchPanel } from '../components/search/SearchPanel.js'
import { closeSearchPanel } from '../components/search/searchPanelState.js'
import { SessionView } from '../components/session/SessionView.js'
import { MobileHeader } from '../components/session/MobileHeader.js'
import { Welcome } from '../components/session/Welcome.js'
import { SettingsDialog } from '../components/settings/SettingsDialog.js'
import { Toast } from '../components/base/Toast.js'
import { showToast } from '../components/base/toastState.js'
import { onUploadNotice } from '../services/attachments.js'
import { Button } from '../components/base/Button.js'
import { stopReadAloud } from '../services/speech/readAloud.js'
import { CollapsedSider } from '../components/sider/CollapsedSider.js'
import { closeMobileSider } from '../components/sider/mobileSiderState.js'
import { MobileSider, Sider } from '../components/sider/Sider.js'
import { LoginScreen } from '../components/auth/LoginScreen.js'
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
  const authStatus = useAuth((state) => state.status)
  const authRequired = useAuth((state) => state.authRequired)
  const loggedIn = useAuth((state) => state.loggedIn)
  const modelsStatus = useCapabilities((state) => state.status)
  const modelsReady = modelsStatus === 'ready'
  const modelsError = modelsStatus === 'error'

  usePreventPageScroll(isMobile)

  useEffect(() => {
    document.documentElement.lang = locale
  }, [locale])

  // 文件数、存储空间达到上限时，附件上只显示「上传失败」，原因用 toast 说明
  useEffect(() => onUploadNotice(showToast), [])
  useEffect(bindChatPersistence, [])

  // 搜索结果面板只属于当前会话
  useEffect(closeSearchPanel, [activeId])
  // 切换会话时停止朗读
  useEffect(stopReadAloud, [activeId])
  // 移动端选中会话、切换布局后收起抽屉
  useEffect(closeMobileSider, [activeId, isMobile])

  // 打开页面先确认是否需要登录；后端连不上时留在错误状态，由界面重试。
  useEffect(() => {
    void initializeAuth()
  }, [])

  // 已登录（或不需要登录）后准备本地会话和模型列表；登录页成功后会再调用一次 initChat。
  useEffect(() => {
    if (authStatus === 'ready' && (!authRequired || loggedIn)) {
      void initChat()
      void loadCapabilities()
    }
  }, [authStatus, authRequired, loggedIn])

  const startupError = !ready ? initError : modelsError
  const startupMessage = startupError
    ? t(!ready ? 'sessionListLoadFailed' : 'modelsLoadFailed')
    : t('sessionLoading')

  if (authStatus !== 'ready') {
    return (
      <div className={styles.frame}>
        <main className={styles.main}>
          <div className={styles.loadingView}>
            <div className={styles.loadingState} role="status" aria-live="polite">
              <span>{authStatus === 'error' ? t('serverUnavailable') : t('sessionLoading')}</span>
              {authStatus === 'error' ? (
                <Button variant="outlined" size="m" onClick={() => void refreshAuth()}>
                  {t('retry')}
                </Button>
              ) : null}
            </div>
          </div>
        </main>
      </div>
    )
  }

  if (authRequired && !loggedIn) {
    return <LoginScreen />
  }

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
            {siderCollapsed ? <CollapsedSider /> : null}
            {!ready || !modelsReady || (activeId !== null && !session) ? (
              <div className={styles.loadingView}>
                {isMobile ? <MobileHeader /> : null}
                <div className={styles.loadingState} role="status" aria-live="polite">
                  <span>
                    {!ready || !modelsReady
                      ? startupMessage
                      : sessionLoadError
                        ? t('sessionLoadFailed')
                        : t('sessionLoading')}
                  </span>
                  {(!ready || !modelsReady ? startupError : sessionLoadError) ? (
                    <Button
                      variant="outlined"
                      size="m"
                      onClick={() => {
                        if (!ready) {
                          void initChat()
                        }
                        if (modelsError) {
                          void loadCapabilities(true)
                        }
                        if (ready && !modelsError && activeId !== null) {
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
          </div>
        </main>
        <SearchPanel />
      </div>
      <SettingsDialog />
      <Toast />
    </>
  )
}
