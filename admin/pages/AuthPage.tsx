import { useState } from 'react'
import type { FormEvent } from 'react'
import { AdminApiError, adminApi } from '../api.js'
import { useAdminI18n } from '../i18n.js'
import { messageOf } from '../utils.js'

type AuthPageProps = {
  mode: 'setup' | 'login'
  onAuthenticated: () => void
}

const MIN_PASSWORD_LENGTH = 6

export const AuthPage = ({ mode, onAuthenticated }: AuthPageProps) => {
  const { locale, setLocale, t } = useAdminI18n()
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    setError('')
    const normalized = password.trim()
    if (mode === 'setup') {
      if (normalized.length < MIN_PASSWORD_LENGTH) {
        setError(t('auth.tooShort', { count: MIN_PASSWORD_LENGTH }))
        return
      }
      if (normalized !== confirm.trim()) {
        setError(t('auth.mismatch'))
        return
      }
    }
    setSubmitting(true)
    try {
      if (mode === 'setup') {
        await adminApi.setup(password)
      } else {
        await adminApi.login(password)
      }
      onAuthenticated()
    } catch (failure) {
      if (failure instanceof AdminApiError) {
        if (failure.status === 401) {
          setError(t('auth.wrongPassword'))
        } else if (failure.status === 429) {
          setError(t('auth.rateLimited'))
        } else if (failure.status === 409 && mode === 'setup') {
          setError(t('auth.setupConflict'))
        } else {
          setError(failure.message)
        }
      } else {
        setError(messageOf(failure))
      }
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="auth-page">
      <div className="auth-topbar">
        <span className="brand brand-small">
          <span className="brand-mark">C</span>
          ChatBot Admin
        </span>
        <div className="topbar-actions">
          <a className="button ghost small" href="/">
            {t('auth.chatLink')}
          </a>
          <button
            type="button"
            className="button ghost small"
            onClick={() => setLocale(locale === 'zh-CN' ? 'en-US' : 'zh-CN')}
          >
            {locale === 'zh-CN' ? 'EN' : '中文'}
          </button>
        </div>
      </div>
      <main className="auth-main">
        <form className="card auth-card" onSubmit={(event) => void submit(event)}>
          <div className="auth-heading">
            <span className="brand-mark brand-mark-large">C</span>
            <h1>{mode === 'setup' ? t('auth.setupTitle') : t('auth.loginTitle')}</h1>
            <p className="page-subtitle">
              {mode === 'setup' ? t('auth.setupIntro') : t('auth.loginIntro')}
            </p>
          </div>
          {error === '' ? null : (
            <div className="alert alert-error" role="alert">
              {error}
            </div>
          )}
          <div className="field">
            <label htmlFor="admin-password">{t('auth.password')}</label>
            <input
              id="admin-password"
              className="input"
              type="password"
              value={password}
              autoComplete={mode === 'setup' ? 'new-password' : 'current-password'}
              autoFocus
              disabled={submitting}
              onChange={(event) => setPassword(event.target.value)}
            />
          </div>
          {mode === 'setup' ? (
            <div className="field">
              <label htmlFor="admin-password-confirm">{t('auth.confirmPassword')}</label>
              <input
                id="admin-password-confirm"
                className="input"
                type="password"
                value={confirm}
                autoComplete="new-password"
                disabled={submitting}
                onChange={(event) => setConfirm(event.target.value)}
              />
            </div>
          ) : null}
          {mode === 'setup' ? <p className="field-hint">{t('auth.envNote')}</p> : null}
          <button className="button primary auth-submit" type="submit" disabled={submitting}>
            {submitting
              ? t('auth.submitting')
              : mode === 'setup'
                ? t('auth.setupSubmit')
                : t('auth.loginSubmit')}
          </button>
        </form>
      </main>
    </div>
  )
}
