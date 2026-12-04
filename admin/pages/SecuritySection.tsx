import { useState } from 'react'
import type { FormEvent } from 'react'
import { AdminApiError, adminApi } from '../api.js'
import { UsersCard } from '../components/UsersCard.js'
import { useAdminI18n } from '../i18n.js'
import type { AdminStatus } from '../types.js'
import { messageOf } from '../utils.js'

type SecuritySectionProps = {
  status: AdminStatus
  onLoggedOut: () => void
  onToast: (message: string) => void
}

const MIN_PASSWORD_LENGTH = 6

export const SecuritySection = ({ status, onLoggedOut, onToast }: SecuritySectionProps) => {
  const { t } = useAdminI18n()
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [loggingOut, setLoggingOut] = useState(false)
  const [error, setError] = useState('')

  const sourceLabel =
    status.passwordSource === 'env'
      ? t('security.sourceEnv')
      : status.passwordSource === 'file'
        ? t('security.sourceFile')
        : t('security.sourceUninitialized')

  const changePassword = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    setError('')
    const normalized = newPassword.trim()
    if (normalized.length < MIN_PASSWORD_LENGTH) {
      setError(t('auth.tooShort', { count: MIN_PASSWORD_LENGTH }))
      return
    }
    if (normalized !== confirmPassword.trim()) {
      setError(t('auth.mismatch'))
      return
    }
    setSubmitting(true)
    try {
      await adminApi.changePassword(currentPassword, newPassword)
      setCurrentPassword('')
      setNewPassword('')
      setConfirmPassword('')
      onToast(t('security.changed'))
    } catch (failure) {
      if (failure instanceof AdminApiError && failure.status === 401) {
        setError(t('security.currentWrong'))
      } else {
        setError(messageOf(failure))
      }
    } finally {
      setSubmitting(false)
    }
  }

  const logout = async (): Promise<void> => {
    setLoggingOut(true)
    setError('')
    try {
      await adminApi.logout()
      onLoggedOut()
    } catch (failure) {
      setError(messageOf(failure))
      setLoggingOut(false)
    }
  }

  return (
    <section className="page">
      <div className="page-header">
        <div>
          <h1>{t('security.title')}</h1>
          <p className="page-subtitle">{t('security.subtitle')}</p>
        </div>
      </div>

      <UsersCard onToast={onToast} />

      <article className="card">
        <div className="card-header">
          <h2>{t('security.passwordSource')}</h2>
          <span className="badge badge-info">{sourceLabel}</span>
        </div>
        <div className="card-body">
          {error === '' ? null : (
            <div className="alert alert-error" role="alert">
              <span>{error}</span>
              <button type="button" className="button ghost small" onClick={() => setError('')}>
                {t('app.dismiss')}
              </button>
            </div>
          )}
          {status.passwordSource === 'file' ? (
            <form className="stack" onSubmit={(event) => void changePassword(event)}>
              <h3 className="section-title-sub">{t('security.changeTitle')}</h3>
              <div className="field">
                <label htmlFor="security-current">{t('security.currentPassword')}</label>
                <input
                  id="security-current"
                  className="input"
                  type="password"
                  value={currentPassword}
                  autoComplete="current-password"
                  disabled={submitting}
                  onChange={(event) => setCurrentPassword(event.target.value)}
                />
              </div>
              <div className="field-grid">
                <div className="field">
                  <label htmlFor="security-new">{t('security.newPassword')}</label>
                  <input
                    id="security-new"
                    className="input"
                    type="password"
                    value={newPassword}
                    autoComplete="new-password"
                    disabled={submitting}
                    onChange={(event) => setNewPassword(event.target.value)}
                  />
                </div>
                <div className="field">
                  <label htmlFor="security-confirm">{t('security.confirmPassword')}</label>
                  <input
                    id="security-confirm"
                    className="input"
                    type="password"
                    value={confirmPassword}
                    autoComplete="new-password"
                    disabled={submitting}
                    onChange={(event) => setConfirmPassword(event.target.value)}
                  />
                </div>
              </div>
              <div>
                <button type="submit" className="button primary" disabled={submitting}>
                  {submitting ? t('security.changing') : t('security.changeSubmit')}
                </button>
              </div>
            </form>
          ) : (
            <div className="stack">
              <h3 className="section-title-sub">
                {status.passwordSource === 'env'
                  ? t('security.envTitle')
                  : t('security.uninitialized')}
              </h3>
              {status.passwordSource === 'env' ? (
                <p className="field-hint">{t('security.envNote')}</p>
              ) : null}
            </div>
          )}
        </div>
      </article>

      <article className="card">
        <div className="card-header">
          <h2>{t('security.logout')}</h2>
        </div>
        <div className="card-body">
          <div>
            <button
              type="button"
              className="button secondary"
              disabled={loggingOut}
              onClick={() => void logout()}
            >
              {loggingOut ? t('security.loggingOut') : t('security.logout')}
            </button>
          </div>
        </div>
      </article>
    </section>
  )
}
