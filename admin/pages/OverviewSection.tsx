import { useState } from 'react'
import { adminApi } from '../api.js'
import { useAdminI18n } from '../i18n.js'
import type { AdminInfraDto, SystemStatusResponse } from '../types.js'
import { formatUptime, messageOf } from '../utils.js'

type OverviewSectionProps = {
  systemStatus: SystemStatusResponse
  infra: AdminInfraDto
  onRefresh: () => Promise<void>
  onToast: (message: string) => void
}

type BadgeTone = 'ok' | 'warn' | 'danger' | 'muted' | 'info'

const Badge = ({ tone, children }: { tone: BadgeTone; children: string }) => (
  <span className={`badge badge-${tone}`}>{children}</span>
)

export const OverviewSection = ({
  systemStatus,
  infra,
  onRefresh,
  onToast,
}: OverviewSectionProps) => {
  const { t } = useAdminI18n()
  const [refreshing, setRefreshing] = useState(false)
  const [pulling, setPulling] = useState(false)
  const [pullError, setPullError] = useState('')

  const sandbox =
    systemStatus.sandbox.available === true
      ? { tone: 'ok' as const, text: t('overview.sandboxAvailable') }
      : systemStatus.sandbox.reason === 'image'
        ? { tone: 'warn' as const, text: t('overview.sandboxImageMissing') }
        : { tone: 'danger' as const, text: t('overview.sandboxDockerUnavailable') }

  const searchTone: BadgeTone = !systemStatus.search.enabled
    ? 'muted'
    : systemStatus.search.available
      ? 'ok'
      : 'warn'
  const searchText = !systemStatus.search.enabled
    ? t('common.disabled')
    : systemStatus.search.available
      ? t('common.available')
      : t('common.unavailable')
  const searchProvider =
    systemStatus.search.provider === 'anthropic'
      ? t('overview.searchAnthropic')
      : t('overview.searchDeepseek')

  const fetchTone: BadgeTone = systemStatus.fetch.available ? 'ok' : 'warn'
  const fetchText = systemStatus.fetch.available ? t('common.available') : t('common.unavailable')
  const fetchProvider =
    systemStatus.fetch.provider === 'local' ? t('overview.fetchLocal') : t('overview.fetchDeepseek')

  const titleTone: BadgeTone = !systemStatus.title.enabled
    ? 'muted'
    : systemStatus.title.activeModel === null
      ? 'warn'
      : 'ok'
  const titleText = !systemStatus.title.enabled
    ? t('common.disabled')
    : systemStatus.title.activeModel === null
      ? t('overview.modelMissing')
      : t('common.running')
  const titleModel = systemStatus.title.activeModel ?? systemStatus.title.configuredModel

  const memoryTone: BadgeTone = !systemStatus.memory.enabled
    ? 'muted'
    : systemStatus.memory.active
      ? 'ok'
      : 'warn'
  const memoryText = !systemStatus.memory.enabled
    ? t('common.disabled')
    : systemStatus.memory.active
      ? t('common.running')
      : t('overview.modelMissing')

  const refresh = async (): Promise<void> => {
    setRefreshing(true)
    try {
      await onRefresh()
    } catch (error) {
      setPullError(messageOf(error))
    } finally {
      setRefreshing(false)
    }
  }

  const pull = async (): Promise<void> => {
    setPulling(true)
    setPullError('')
    try {
      const result = await adminApi.pullSandboxImage(systemStatus.sandboxImage)
      if (result.ok) {
        onToast(t('overview.pullSuccess', { image: result.image }))
        void onRefresh().catch(() => undefined)
      } else {
        setPullError(t('overview.pullFailed', { error: result.error ?? '' }))
      }
    } catch (error) {
      setPullError(t('overview.pullFailed', { error: messageOf(error) }))
    } finally {
      setPulling(false)
    }
  }

  const envOverrides = Object.entries(infra.envOverrides).filter(
    (entry): entry is [string, string] => entry[1] !== undefined
  )

  return (
    <section className="page">
      <div className="page-header">
        <div>
          <h1>{t('overview.title')}</h1>
          <p className="page-subtitle">{t('overview.subtitle')}</p>
        </div>
      </div>

      <div className="grid grid-2">
        <article className="card">
          <div className="card-header">
            <h2>{t('overview.sandbox')}</h2>
            <Badge tone={sandbox.tone}>{sandbox.text}</Badge>
          </div>
          <div className="card-body">
            <dl className="kv">
              <div>
                <dt>{t('overview.image')}</dt>
                <dd>
                  <code>{systemStatus.sandboxImage}</code>
                </dd>
              </div>
            </dl>
            {pullError === '' ? null : (
              <div className="alert alert-error" role="alert">
                {pullError}
              </div>
            )}
            <div className="button-row">
              <button
                type="button"
                className="button secondary"
                disabled={refreshing}
                onClick={() => void refresh()}
              >
                {refreshing ? t('overview.refreshing') : t('overview.refresh')}
              </button>
              <button
                type="button"
                className="button primary"
                disabled={pulling}
                onClick={() => void pull()}
              >
                {pulling ? t('overview.pulling') : t('overview.pullImage')}
              </button>
            </div>
          </div>
        </article>

        <article className="card">
          <div className="card-header">
            <h2>{t('overview.summary')}</h2>
          </div>
          <div className="card-body">
            <dl className="kv">
              <div>
                <dt>{t('overview.activeTurns')}</dt>
                <dd>{systemStatus.activeTurns}</dd>
              </div>
              <div>
                <dt>{t('overview.uptime')}</dt>
                <dd>{formatUptime(systemStatus.uptimeSec, t)}</dd>
              </div>
            </dl>
          </div>
        </article>
      </div>

      <h2 className="section-title">{t('overview.statusTitle')}</h2>
      <div className="grid grid-4">
        <article className="card">
          <div className="card-header">
            <h2>{t('overview.search')}</h2>
            <Badge tone={searchTone}>{searchText}</Badge>
          </div>
          <div className="card-body">
            <dl className="kv">
              <div>
                <dt>{t('overview.provider')}</dt>
                <dd>{searchProvider}</dd>
              </div>
            </dl>
          </div>
        </article>

        <article className="card">
          <div className="card-header">
            <h2>{t('overview.fetch')}</h2>
            <Badge tone={fetchTone}>{fetchText}</Badge>
          </div>
          <div className="card-body">
            <dl className="kv">
              <div>
                <dt>{t('overview.provider')}</dt>
                <dd>{fetchProvider}</dd>
              </div>
            </dl>
          </div>
        </article>

        <article className="card">
          <div className="card-header">
            <h2>{t('overview.titleFeature')}</h2>
            <Badge tone={titleTone}>{titleText}</Badge>
          </div>
          <div className="card-body">
            <dl className="kv">
              <div>
                <dt>{t('overview.model')}</dt>
                <dd>
                  {titleModel === null || titleModel === '' ? t('common.notSet') : titleModel}
                </dd>
              </div>
            </dl>
          </div>
        </article>

        <article className="card">
          <div className="card-header">
            <h2>{t('overview.memory')}</h2>
            <Badge tone={memoryTone}>{memoryText}</Badge>
          </div>
          <div className="card-body">
            <dl className="kv">
              <div>
                <dt>{t('overview.model')}</dt>
                <dd>
                  {systemStatus.memory.configuredModel === null ||
                  systemStatus.memory.configuredModel === ''
                    ? t('common.notSet')
                    : systemStatus.memory.configuredModel}
                </dd>
              </div>
            </dl>
          </div>
        </article>
      </div>

      <h2 className="section-title">{t('overview.infra')}</h2>
      <article className="card">
        <div className="card-body">
          <dl className="kv kv-wide">
            <div>
              <dt>{t('overview.configPath')}</dt>
              <dd>
                <code>{infra.configPath}</code>
              </dd>
            </div>
            <div>
              <dt>{t('overview.dataDir')}</dt>
              <dd>
                <code>{infra.dataDir}</code>
              </dd>
            </div>
            <div>
              <dt>{t('overview.hostDataDir')}</dt>
              <dd>
                <code>{infra.hostDataDir ?? t('common.none')}</code>
              </dd>
            </div>
            <div>
              <dt>{t('overview.staticDir')}</dt>
              <dd>
                <code>{infra.staticDir ?? t('common.none')}</code>
              </dd>
            </div>
            <div>
              <dt>{t('overview.listen')}</dt>
              <dd>
                <code>{infra.listen}</code>
              </dd>
            </div>
            <div>
              <dt>{t('overview.nodeVersion')}</dt>
              <dd>
                <code>{infra.nodeVersion}</code>
              </dd>
            </div>
            <div>
              <dt>{t('overview.envOverrides')}</dt>
              <dd>
                {envOverrides.length === 0 ? (
                  t('common.none')
                ) : (
                  <span className="env-overrides">
                    {envOverrides.map(([key, value]) => (
                      <span key={key} className="env-override">
                        <code>{key}</code> {value}
                      </span>
                    ))}
                  </span>
                )}
              </dd>
            </div>
          </dl>
        </div>
      </article>
    </section>
  )
}
