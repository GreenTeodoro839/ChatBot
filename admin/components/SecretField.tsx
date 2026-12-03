import { useState } from 'react'
import { useAdminI18n } from '../i18n.js'
import type { SecretInput, SecretView } from '../types.js'

/** 只显示掩码状态的密钥编辑器；真正的密钥永远不回填到输入框。 */

type SecretFieldProps = {
  id: string
  label: string
  view: SecretView
  value: SecretInput | undefined
  onChange: (value: SecretInput | undefined) => void
  /** 可选密钥允许直接清除 */
  optional?: boolean
  hint?: string
  disabled?: boolean
}

type SecretMode = SecretInput['mode']

const statusOf = (
  view: SecretView,
  t: ReturnType<typeof useAdminI18n>['t']
): { text: string; tone: 'ok' | 'warn' | 'muted' } => {
  if (view.source === 'env') {
    return {
      text: `${t('secret.statusEnv', { name: view.ref ?? '' })}${
        view.configured ? '' : t('secret.unsetSuffix')
      }`,
      tone: view.configured ? 'ok' : 'warn',
    }
  }
  if (view.source === 'file') {
    return {
      text: `${t('secret.statusFile', { path: view.ref ?? '' })}${
        view.configured ? '' : t('secret.unsetSuffix')
      }`,
      tone: view.configured ? 'ok' : 'warn',
    }
  }
  if (view.source === 'inline' && view.configured) {
    return {
      text:
        view.preview === undefined
          ? t('secret.statusConfigured')
          : `${t('secret.statusConfigured')} (${view.preview})`,
      tone: 'ok',
    }
  }
  if (view.configured) {
    return { text: t('secret.statusConfigured'), tone: 'ok' }
  }
  return { text: t('secret.statusUnset'), tone: 'muted' }
}

export const SecretField = ({
  id,
  label,
  view,
  value,
  onChange,
  optional = false,
  hint,
  disabled = false,
}: SecretFieldProps) => {
  const { t } = useAdminI18n()
  const [reveal, setReveal] = useState(false)
  const mode: SecretMode = value?.mode ?? 'keep'
  const status = statusOf(view, t)

  const changeMode = (next: SecretMode): void => {
    setReveal(false)
    if (next === 'keep') {
      onChange(undefined)
      return
    }
    if (next === 'clear') {
      onChange({ mode: 'clear' })
      return
    }
    if (next === 'inline') {
      onChange({ mode: 'inline', value: '' })
      return
    }
    if (next === 'env') {
      onChange({ mode: 'env', name: view.source === 'env' ? (view.ref ?? '') : '' })
      return
    }
    onChange({ mode: 'file', path: view.source === 'file' ? (view.ref ?? '') : '' })
  }

  const showClear = view.configured || optional || mode === 'clear'

  return (
    <div className="field secret-field">
      <div className="secret-header">
        <label htmlFor={`${id}-mode`}>{label}</label>
        <span className={`badge badge-${status.tone}`}>{status.text}</span>
      </div>
      <div className="secret-controls">
        <select
          id={`${id}-mode`}
          className="input secret-mode"
          value={mode}
          disabled={disabled}
          onChange={(event) => changeMode(event.target.value as SecretMode)}
        >
          <option value="keep">{t('secret.modeKeep')}</option>
          <option value="inline">{t('secret.modeInline')}</option>
          <option value="env">{t('secret.modeEnv')}</option>
          <option value="file">{t('secret.modeFile')}</option>
          {showClear ? <option value="clear">{t('secret.modeClear')}</option> : null}
        </select>
        {mode === 'inline' ? (
          <div className="input-with-action">
            <input
              id={`${id}-inline`}
              className="input"
              type={reveal ? 'text' : 'password'}
              value={value?.mode === 'inline' ? value.value : ''}
              placeholder={t('secret.inlinePlaceholder')}
              autoComplete="off"
              disabled={disabled}
              onChange={(event) => onChange({ mode: 'inline', value: event.target.value })}
            />
            <button
              type="button"
              className="button ghost small"
              aria-label={reveal ? t('secret.hide') : t('secret.show')}
              disabled={disabled}
              onClick={() => setReveal((previous) => !previous)}
            >
              {reveal ? t('secret.hide') : t('secret.show')}
            </button>
          </div>
        ) : null}
        {mode === 'env' ? (
          <input
            id={`${id}-env`}
            className="input"
            value={value?.mode === 'env' ? value.name : ''}
            placeholder={t('secret.envPlaceholder')}
            autoComplete="off"
            disabled={disabled}
            onChange={(event) => onChange({ mode: 'env', name: event.target.value })}
          />
        ) : null}
        {mode === 'file' ? (
          <input
            id={`${id}-file`}
            className="input code"
            value={value?.mode === 'file' ? value.path : ''}
            placeholder={t('secret.filePlaceholder')}
            autoComplete="off"
            disabled={disabled}
            onChange={(event) => onChange({ mode: 'file', path: event.target.value })}
          />
        ) : null}
      </div>
      {hint === undefined ? null : <p className="field-hint">{hint}</p>}
      {mode === 'clear' ? <p className="field-hint">{t('secret.clearHint')}</p> : null}
      {mode === 'file' ? <p className="field-hint">{t('secret.fileHint')}</p> : null}
    </div>
  )
}
