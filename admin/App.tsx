import { useCallback, useEffect, useMemo, useState } from 'react'
import { adminApi } from './api.js'
import { collectDraftErrors, createDraft, draftSignature, draftToUpdateInput } from './draft.js'
import { useAdminI18n } from './i18n.js'
import { AuthPage } from './pages/AuthPage.js'
import { FeaturesSection } from './pages/FeaturesSection.js'
import { OverviewSection } from './pages/OverviewSection.js'
import { ProvidersSection } from './pages/ProvidersSection.js'
import { SandboxSection } from './pages/SandboxSection.js'
import { SecuritySection } from './pages/SecuritySection.js'
import type {
  AdminConfigDraft,
  AdminConfigResponse,
  AdminSection,
  AdminStatus,
  CatalogResponse,
  SystemStatusResponse,
} from './types.js'
import { messageOf } from './utils.js'

const SECTIONS: AdminSection[] = ['overview', 'providers', 'features', 'sandbox', 'security']

export const App = () => {
  const { locale, setLocale, t } = useAdminI18n()
  const [status, setStatus] = useState<AdminStatus | null>(null)
  const [configResponse, setConfigResponse] = useState<AdminConfigResponse | null>(null)
  const [catalog, setCatalog] = useState<CatalogResponse | null>(null)
  const [systemStatus, setSystemStatus] = useState<SystemStatusResponse | null>(null)
  const [draft, setDraft] = useState<AdminConfigDraft | null>(null)
  const [baseline, setBaseline] = useState('')
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [reloadToken, setReloadToken] = useState(0)
  const [section, setSection] = useState<AdminSection>('overview')
  const [saving, setSaving] = useState(false)
  const [errorBanner, setErrorBanner] = useState('')
  const [toast, setToast] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    const load = async (): Promise<void> => {
      setLoading(true)
      setLoadError('')
      try {
        const nextStatus = await adminApi.getStatus()
        if (cancelled) {
          return
        }
        setStatus(nextStatus)
        if (nextStatus.setupRequired || !nextStatus.loggedIn) {
          setConfigResponse(null)
          setCatalog(null)
          setSystemStatus(null)
          setDraft(null)
          setLoading(false)
          return
        }
        const [config, nextCatalog, nextSystem] = await Promise.all([
          adminApi.getConfig(),
          adminApi.getCatalog(),
          adminApi.getSystemStatus(),
        ])
        if (cancelled) {
          return
        }
        const nextDraft = createDraft(config.config)
        setConfigResponse(config)
        setCatalog(nextCatalog)
        setSystemStatus(nextSystem)
        setDraft(nextDraft)
        setBaseline(draftSignature(nextDraft))
        setLoading(false)
      } catch (error) {
        if (!cancelled) {
          setLoadError(messageOf(error))
          setLoading(false)
        }
      }
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [reloadToken])

  useEffect(() => {
    if (toast === null) {
      return
    }
    const timer = window.setTimeout(() => setToast(null), 3200)
    return () => window.clearTimeout(timer)
  }, [toast])

  useEffect(() => {
    window.scrollTo({ top: 0 })
  }, [section])

  const updateDraft = useCallback(
    (updater: (current: AdminConfigDraft) => AdminConfigDraft): void => {
      setDraft((current) => (current === null ? current : updater(current)))
    },
    []
  )

  const currentSignature = useMemo(() => (draft === null ? '' : draftSignature(draft)), [draft])
  const dirty = draft !== null && currentSignature !== baseline

  const refreshSystemStatus = useCallback(async (): Promise<void> => {
    const next = await adminApi.getSystemStatus()
    setSystemStatus(next)
  }, [])

  const reload = (): void => setReloadToken((value) => value + 1)

  const discard = (): void => {
    if (configResponse === null) {
      return
    }
    const next = createDraft(configResponse.config)
    setDraft(next)
    setBaseline(draftSignature(next))
    setErrorBanner('')
  }

  const save = async (): Promise<void> => {
    if (draft === null) {
      return
    }
    const problems = collectDraftErrors(draft, t)
    if (problems.length > 0) {
      setErrorBanner(problems.join('\n'))
      return
    }
    setSaving(true)
    setErrorBanner('')
    try {
      const updated = await adminApi.updateConfig(draftToUpdateInput(draft))
      const nextDraft = createDraft(updated.config)
      setConfigResponse(updated)
      setDraft(nextDraft)
      setBaseline(draftSignature(nextDraft))
      setToast(t('app.saved'))
      const nextSystem = await adminApi.getSystemStatus().catch(() => null)
      if (nextSystem !== null) {
        setSystemStatus(nextSystem)
      }
    } catch (error) {
      setErrorBanner(t('error.save', { message: messageOf(error) }))
    } finally {
      setSaving(false)
    }
  }

  if (loading) {
    return (
      <div className="boot-screen">
        <span className="brand-mark brand-mark-large">C</span>
        <h1>ChatBot Admin</h1>
        <p>{t('app.loading')}</p>
      </div>
    )
  }

  if (loadError !== '' || status === null) {
    return (
      <div className="boot-screen">
        <span className="brand-mark brand-mark-large">C</span>
        <h1>{t('app.loadFailed')}</h1>
        {loadError === '' ? null : <p className="field-error">{loadError}</p>}
        <button type="button" className="button primary" onClick={reload}>
          {t('app.retry')}
        </button>
      </div>
    )
  }

  if (status.setupRequired || !status.loggedIn) {
    return <AuthPage mode={status.setupRequired ? 'setup' : 'login'} onAuthenticated={reload} />
  }

  if (configResponse === null || catalog === null || systemStatus === null || draft === null) {
    return (
      <div className="boot-screen">
        <span className="brand-mark brand-mark-large">C</span>
        <p>{t('app.loading')}</p>
      </div>
    )
  }

  const labels: Record<AdminSection, string> = {
    overview: t('nav.overview'),
    providers: t('nav.providers'),
    features: t('nav.features'),
    sandbox: t('nav.sandbox'),
    security: t('nav.security'),
  }

  return (
    <div className="admin-shell">
      <header className="topbar">
        <a className="brand" href="/admin/">
          <span className="brand-mark">C</span>
          ChatBot Admin
        </a>
        <div className="topbar-actions">
          <a className="button ghost small" href="/">
            {t('app.chatLink')}
          </a>
          <button
            type="button"
            className="button ghost small"
            onClick={() => setLocale(locale === 'zh-CN' ? 'en-US' : 'zh-CN')}
          >
            {locale === 'zh-CN' ? 'EN' : '中文'}
          </button>
        </div>
      </header>

      <div className="shell-body">
        <aside className="sidebar">
          <nav className="nav" aria-label="Admin sections">
            {SECTIONS.map((item) => (
              <button
                key={item}
                type="button"
                className={item === section ? 'nav-button nav-button-active' : 'nav-button'}
                aria-current={item === section ? 'page' : undefined}
                onClick={() => setSection(item)}
              >
                {labels[item]}
              </button>
            ))}
          </nav>
        </aside>

        <main className="main">
          <div className="main-inner">
            {errorBanner === '' ? null : (
              <div className="alert alert-error" role="alert">
                <span>{errorBanner}</span>
                <button
                  type="button"
                  className="button ghost small"
                  onClick={() => setErrorBanner('')}
                >
                  {t('app.dismiss')}
                </button>
              </div>
            )}

            {section === 'overview' ? (
              <OverviewSection
                systemStatus={systemStatus}
                infra={configResponse.infra}
                onRefresh={refreshSystemStatus}
                onToast={setToast}
              />
            ) : null}

            {section === 'providers' ? (
              <ProvidersSection
                providers={draft.providers}
                catalog={catalog}
                onChange={(providers) => updateDraft((current) => ({ ...current, providers }))}
              />
            ) : null}

            {section === 'features' ? (
              <FeaturesSection
                draft={draft}
                catalog={catalog}
                onChange={(next) => updateDraft(() => next)}
              />
            ) : null}

            {section === 'sandbox' ? (
              <SandboxSection
                sandbox={draft.sandbox}
                onChange={(sandbox) => updateDraft((current) => ({ ...current, sandbox }))}
              />
            ) : null}

            {section === 'security' ? (
              <SecuritySection status={status} onLoggedOut={reload} onToast={setToast} />
            ) : null}

            {dirty ? (
              <div className="save-bar">
                <span className="save-bar-text">{t('app.unsaved')}</span>
                <div className="button-row">
                  <button
                    type="button"
                    className="button secondary"
                    disabled={saving}
                    onClick={discard}
                  >
                    {t('app.discard')}
                  </button>
                  <button
                    type="button"
                    className="button primary"
                    disabled={saving}
                    onClick={() => void save()}
                  >
                    {saving ? t('app.saving') : t('app.save')}
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        </main>
      </div>

      {toast === null ? null : (
        <div className="toast" role="status">
          {toast}
        </div>
      )}
    </div>
  )
}
