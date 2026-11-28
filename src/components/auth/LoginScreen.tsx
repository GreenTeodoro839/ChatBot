import { useState, type FormEvent } from 'react'
import { useIsMobile } from '../../app/viewport.js'
import { useTranslate, type TranslationKey } from '../../i18n/index.js'
import { ApiError } from '../../services/api/client.js'
import { login } from '../../services/auth.js'
import { initChat } from '../../services/chat/store.js'
import { Button } from '../base/Button.js'
import styles from './LoginScreen.module.css'

/** 未登录时占满页面：应用名、口令输入框和登录按钮；回车提交。 */
export const LoginScreen = () => {
  const t = useTranslate()
  const isMobile = useIsMobile()
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<TranslationKey | null>(null)

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const value = password.trim()
    if (!value || busy) {
      return
    }
    setBusy(true)
    setError(null)
    try {
      await login(value)
      setPassword('')
      // 登录成功后准备本地会话；模型列表由 App 的启动流程一并拉取。
      void initChat()
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 401) {
        setError('loginWrongPassword')
      } else if (failure instanceof ApiError && failure.status === 429) {
        setError('loginTooManyAttempts')
      } else if (failure instanceof ApiError && failure.kind === 'network') {
        setError('serverUnavailable')
      } else {
        setError('loginFailed')
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={styles.screen}>
      <form className={styles.form} onSubmit={(event) => void submit(event)}>
        <div className={styles.brand}>{t('appName')}</div>
        <input
          className={styles.input}
          type="password"
          aria-label={t('loginPasswordPlaceholder')}
          placeholder={t('loginPasswordPlaceholder')}
          autoComplete="current-password"
          // 移动端不自动聚焦，避免一打开就弹出键盘
          autoFocus={!isMobile}
          value={password}
          onChange={(event) => {
            setPassword(event.target.value)
            setError(null)
          }}
        />
        <div className={styles.error} role={error ? 'alert' : undefined}>
          {error ? t(error) : null}
        </div>
        <Button type="submit" size="l" block disabled={busy || password.trim() === ''}>
          {busy ? t('loginSigningIn') : t('loginButton')}
        </Button>
      </form>
    </div>
  )
}
