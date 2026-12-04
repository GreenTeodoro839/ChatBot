import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import type { UserSummary } from '../../shared/users.js'
import { adminApi } from '../api.js'
import { useAdminI18n } from '../i18n.js'
import { messageOf } from '../utils.js'

type UsersCardProps = {
  onToast: (message: string) => void
}

type FormMode =
  | { kind: 'add' }
  | { kind: 'rename'; id: string; name: string }
  | { kind: 'password'; id: string; name: string }

/** 「安全」页的登录用户卡片：列表、增删改和卡片内的小表单。 */
export const UsersCard = ({ onToast }: UsersCardProps) => {
  const { locale, t } = useAdminI18n()
  const [users, setUsers] = useState<UserSummary[] | null>(null)
  const [loadError, setLoadError] = useState('')
  const [reloadToken, setReloadToken] = useState(0)
  const [mode, setMode] = useState<FormMode | null>(null)
  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState('')
  const [actionError, setActionError] = useState('')

  useEffect(() => {
    let cancelled = false
    setLoadError('')
    const load = async (): Promise<void> => {
      try {
        const response = await adminApi.getUsers()
        if (!cancelled) {
          setUsers(response.users)
        }
      } catch (failure) {
        if (!cancelled) {
          setLoadError(messageOf(failure))
        }
      }
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [reloadToken])

  const formatCreatedAt = (createdAt: number): string =>
    new Date(createdAt).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })

  const resetForm = (): void => {
    setName('')
    setPassword('')
    setConfirm('')
    setFormError('')
  }

  const closeForm = (): void => {
    setMode(null)
    resetForm()
  }

  const openAdd = (): void => {
    if (mode?.kind === 'add') {
      closeForm()
      return
    }
    setActionError('')
    setMode({ kind: 'add' })
    resetForm()
  }

  const openRename = (user: UserSummary): void => {
    setActionError('')
    setMode({ kind: 'rename', id: user.id, name: user.name })
    resetForm()
    setName(user.name)
  }

  const openPassword = (user: UserSummary): void => {
    setActionError('')
    setMode({ kind: 'password', id: user.id, name: user.name })
    resetForm()
  }

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (mode === null) {
      return
    }
    setFormError('')
    const normalizedName = name.trim()
    const normalizedPassword = password.trim()
    if (mode.kind !== 'password' && normalizedName === '') {
      setFormError(t('security.usersNameRequired'))
      return
    }
    if (mode.kind !== 'rename') {
      if (normalizedPassword === '') {
        setFormError(t('security.usersPasswordRequired'))
        return
      }
      if (normalizedPassword !== confirm.trim()) {
        setFormError(t('security.usersPasswordMismatch'))
        return
      }
    }
    setSubmitting(true)
    try {
      if (mode.kind === 'add') {
        const response = await adminApi.addUser({
          name: normalizedName,
          password: normalizedPassword,
        })
        setUsers(response.users)
        onToast(t('security.usersAdded', { name: normalizedName }))
      } else if (mode.kind === 'rename') {
        const response = await adminApi.renameUser(mode.id, { name: normalizedName })
        setUsers(response.users)
        onToast(t('security.usersRenamed', { name: normalizedName }))
      } else {
        const response = await adminApi.setUserPassword(mode.id, {
          password: normalizedPassword,
        })
        setUsers(response.users)
        onToast(t('security.usersPasswordChanged', { name: mode.name }))
      }
      closeForm()
    } catch (failure) {
      setFormError(messageOf(failure))
    } finally {
      setSubmitting(false)
    }
  }

  const remove = async (user: UserSummary): Promise<void> => {
    const isLast = users !== null && users.length === 1
    const question = isLast
      ? t('security.usersDeleteConfirmLast', { name: user.name })
      : t('security.usersDeleteConfirm', { name: user.name })
    // 后台没有对话框组件，删除确认用系统弹窗。
    // oxlint-disable-next-line no-alert
    if (!window.confirm(question)) {
      return
    }
    setActionError('')
    setSubmitting(true)
    try {
      const response = await adminApi.deleteUser(user.id)
      setUsers(response.users)
      if (mode !== null && mode.kind !== 'add' && mode.id === user.id) {
        closeForm()
      }
      onToast(t('security.usersDeleted', { name: user.name }))
    } catch (failure) {
      setActionError(messageOf(failure))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <article className="card">
      <div className="card-header">
        <h2>{t('security.usersTitle')}</h2>
        <button
          type="button"
          className="button primary small"
          disabled={users === null || submitting}
          onClick={openAdd}
        >
          {t('security.usersAdd')}
        </button>
      </div>
      <div className="card-body">
        <p className="field-hint">{t('security.usersHint')}</p>

        {actionError === '' ? null : (
          <div className="alert alert-error" role="alert">
            <span>{actionError}</span>
            <button type="button" className="button ghost small" onClick={() => setActionError('')}>
              {t('app.dismiss')}
            </button>
          </div>
        )}

        {loadError !== '' ? (
          <div className="alert alert-error" role="alert">
            <span>{t('security.usersLoadFailed', { message: loadError })}</span>
            <button
              type="button"
              className="button ghost small"
              disabled={submitting}
              onClick={() => setReloadToken((value) => value + 1)}
            >
              {t('app.retry')}
            </button>
          </div>
        ) : users === null ? (
          <p className="empty-note">{t('security.usersLoading')}</p>
        ) : users.length === 0 ? (
          <p className="empty-note">{t('security.usersEmpty')}</p>
        ) : (
          <ul className="user-list">
            {users.map((user) => (
              <li key={user.id} className="user-row">
                <div className="user-identity">
                  <span className="user-name">{user.name}</span>
                  <code className="user-id" title={`users/${user.id}/`}>
                    {user.id}
                  </code>
                  <span className="user-created">
                    {t('security.usersCreatedAt', { time: formatCreatedAt(user.createdAt) })}
                  </span>
                </div>
                <div className="button-row user-actions">
                  <button
                    type="button"
                    className="button ghost small"
                    disabled={submitting}
                    onClick={() => openRename(user)}
                  >
                    {t('security.usersRename')}
                  </button>
                  <button
                    type="button"
                    className="button ghost small"
                    disabled={submitting}
                    onClick={() => openPassword(user)}
                  >
                    {t('security.usersChangePassword')}
                  </button>
                  <button
                    type="button"
                    className="button ghost small danger-text"
                    disabled={submitting}
                    onClick={() => void remove(user)}
                  >
                    {t('security.usersDelete')}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}

        {mode === null ? null : (
          <form className="stack" onSubmit={(event) => void submit(event)}>
            <h3 className="section-title-sub">
              {mode.kind === 'add'
                ? t('security.usersAddTitle')
                : mode.kind === 'rename'
                  ? t('security.usersRenameTitle', { name: mode.name })
                  : t('security.usersPasswordTitle', { name: mode.name })}
            </h3>
            {mode.kind === 'password' ? null : (
              <div className="field">
                <label htmlFor="users-name">{t('security.usersName')}</label>
                <input
                  id="users-name"
                  className="input"
                  value={name}
                  autoFocus
                  disabled={submitting}
                  onChange={(event) => setName(event.target.value)}
                />
              </div>
            )}
            {mode.kind === 'rename' ? null : (
              <div className="field-grid">
                <div className="field">
                  <label htmlFor="users-password">{t('security.usersPassword')}</label>
                  <input
                    id="users-password"
                    className="input"
                    type="password"
                    value={password}
                    autoComplete="new-password"
                    autoFocus={mode.kind === 'password'}
                    disabled={submitting}
                    onChange={(event) => setPassword(event.target.value)}
                  />
                </div>
                <div className="field">
                  <label htmlFor="users-confirm">{t('security.usersConfirmPassword')}</label>
                  <input
                    id="users-confirm"
                    className="input"
                    type="password"
                    value={confirm}
                    autoComplete="new-password"
                    disabled={submitting}
                    onChange={(event) => setConfirm(event.target.value)}
                  />
                </div>
              </div>
            )}
            {formError === '' ? null : (
              <p className="field-error" role="alert">
                {formError}
              </p>
            )}
            <div className="button-row">
              <button type="submit" className="button primary" disabled={submitting}>
                {submitting
                  ? t('security.usersSubmitting')
                  : mode.kind === 'add'
                    ? t('security.usersSubmitAdd')
                    : mode.kind === 'rename'
                      ? t('security.usersSubmitRename')
                      : t('security.usersSubmitPassword')}
              </button>
              <button
                type="button"
                className="button secondary"
                disabled={submitting}
                onClick={closeForm}
              >
                {t('security.usersCancel')}
              </button>
            </div>
          </form>
        )}
      </div>
    </article>
  )
}
