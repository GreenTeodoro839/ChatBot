import { NumberInput } from '../components/NumberInput.js'
import { SecretField } from '../components/SecretField.js'
import { ModelSelect } from '../components/ModelSelect.js'
import { fetchInheritsSearch, liveModelOptions } from '../draft.js'
import { useAdminI18n } from '../i18n.js'
import type {
  AdminConfigDraft,
  AuthDraft,
  CatalogResponse,
  FetchDraft,
  MemoryDraft,
  SearchDraft,
  TitleDraft,
} from '../types.js'
import { formatDuration } from '../utils.js'

type FeaturesSectionProps = {
  draft: AdminConfigDraft
  catalog: CatalogResponse
  onChange: (draft: AdminConfigDraft) => void
}

type ToggleProps = {
  id: string
  checked: boolean
  onChange: (checked: boolean) => void
  label: string
}

const Toggle = ({ id, checked, onChange, label }: ToggleProps) => (
  <label className="toggle" htmlFor={id}>
    <input
      id={id}
      type="checkbox"
      checked={checked}
      onChange={(event) => onChange(event.target.checked)}
    />
    <span className="toggle-track" aria-hidden="true">
      <span className="toggle-thumb" />
    </span>
    <span className="toggle-label">{label}</span>
  </label>
)

export const FeaturesSection = ({ draft, catalog, onChange }: FeaturesSectionProps) => {
  const { t } = useAdminI18n()
  const options = liveModelOptions(draft, catalog)
  const inherited = fetchInheritsSearch(draft)

  const patchAuth = (values: Partial<AuthDraft>): void =>
    onChange({ ...draft, auth: { ...draft.auth, ...values } })
  const patchSearch = (values: Partial<SearchDraft>): void =>
    onChange({ ...draft, search: { ...draft.search, ...values } })
  const patchFetch = (values: Partial<FetchDraft>): void =>
    onChange({ ...draft, fetch: { ...draft.fetch, ...values } })
  const patchTitle = (values: Partial<TitleDraft>): void =>
    onChange({ ...draft, title: { ...draft.title, ...values } })
  const patchMemory = (values: Partial<MemoryDraft>): void =>
    onChange({ ...draft, memory: { ...draft.memory, ...values } })

  return (
    <section className="page">
      <div className="page-header">
        <div>
          <h1>{t('features.title')}</h1>
          <p className="page-subtitle">{t('features.subtitle')}</p>
        </div>
      </div>

      <article className="card">
        <div className="card-header">
          <h2>{t('features.authTitle')}</h2>
          <Toggle
            id="auth-enabled"
            checked={draft.auth.enabled}
            label={t('features.authEnable')}
            onChange={(checked) => patchAuth({ enabled: checked })}
          />
        </div>
        <div className="card-body">
          <p className="field-hint">{t('features.authNote')}</p>
          <fieldset className="feature-fields" disabled={!draft.auth.enabled}>
            <SecretField
              id="auth-password"
              label={t('features.authPassword')}
              view={draft.auth.password}
              value={draft.auth.passwordInput}
              onChange={(value) => patchAuth({ passwordInput: value })}
            />
          </fieldset>
        </div>
      </article>

      <article className="card">
        <div className="card-header">
          <h2>{t('features.searchTitle')}</h2>
          <Toggle
            id="search-enabled"
            checked={draft.search.enabled}
            label={t('features.searchEnable')}
            onChange={(checked) => patchSearch({ enabled: checked })}
          />
        </div>
        <div className="card-body">
          <p className="field-hint">{t('features.searchNote')}</p>
          <fieldset className="feature-fields" disabled={!draft.search.enabled}>
            <div className="field">
              <label htmlFor="search-provider">{t('features.searchProvider')}</label>
              <select
                id="search-provider"
                className="input"
                value={draft.search.provider}
                onChange={(event) =>
                  patchSearch({
                    provider: event.target.value === 'anthropic' ? 'anthropic' : 'deepseek',
                  })
                }
              >
                <option value="deepseek">{t('overview.searchDeepseek')}</option>
                <option value="anthropic">{t('overview.searchAnthropic')}</option>
              </select>
            </div>
            <SecretField
              id="search-api-key"
              label="API Key"
              view={draft.search.apiKey}
              value={draft.search.apiKeyInput}
              onChange={(value) => patchSearch({ apiKeyInput: value })}
            />
            {draft.search.provider === 'anthropic' ? (
              <div className="field-grid">
                <div className="field">
                  <label htmlFor="search-anthropic-base-url">
                    {t('features.anthropicBaseUrl')}
                  </label>
                  <input
                    id="search-anthropic-base-url"
                    className="input code"
                    value={draft.search.anthropic.baseUrl}
                    onChange={(event) =>
                      patchSearch({
                        anthropic: { ...draft.search.anthropic, baseUrl: event.target.value },
                      })
                    }
                  />
                </div>
                <div className="field">
                  <label htmlFor="search-anthropic-model">{t('features.anthropicModel')}</label>
                  <input
                    id="search-anthropic-model"
                    className="input code"
                    value={draft.search.anthropic.model}
                    onChange={(event) =>
                      patchSearch({
                        anthropic: { ...draft.search.anthropic, model: event.target.value },
                      })
                    }
                  />
                </div>
                <div className="field">
                  <label htmlFor="search-anthropic-max-uses">
                    {t('features.anthropicMaxUses')}
                  </label>
                  <NumberInput
                    id="search-anthropic-max-uses"
                    value={draft.search.anthropic.maxUses}
                    min={1}
                    step={1}
                    onChange={(value) =>
                      patchSearch({
                        anthropic: { ...draft.search.anthropic, maxUses: value ?? 0 },
                      })
                    }
                  />
                </div>
              </div>
            ) : null}
          </fieldset>
        </div>
      </article>

      <article className="card">
        <div className="card-header">
          <h2>{t('features.fetchTitle')}</h2>
          {inherited ? (
            <span className="badge badge-info">{t('features.fetchInherited')}</span>
          ) : null}
        </div>
        <div className="card-body">
          <div className="field">
            <label htmlFor="fetch-provider">{t('features.fetchProvider')}</label>
            <select
              id="fetch-provider"
              className="input"
              value={draft.fetch.provider}
              onChange={(event) =>
                patchFetch({
                  provider: event.target.value === 'local' ? 'local' : 'deepseek',
                })
              }
            >
              <option value="deepseek">{t('overview.fetchDeepseek')}</option>
              <option value="local">{t('overview.fetchLocal')}</option>
            </select>
          </div>
          <p className="field-hint">{t('features.fetchNote')}</p>
          <SecretField
            id="fetch-api-key"
            label={t('features.fetchOwnKey')}
            view={draft.fetch.apiKey}
            value={draft.fetch.apiKeyInput}
            optional
            onChange={(value) => patchFetch({ apiKeyInput: value })}
          />
        </div>
      </article>

      <article className="card">
        <div className="card-header">
          <h2>{t('features.titleTitle')}</h2>
          <Toggle
            id="title-enabled"
            checked={draft.title.enabled}
            label={t('features.titleEnable')}
            onChange={(checked) => patchTitle({ enabled: checked })}
          />
        </div>
        <div className="card-body">
          <p className="field-hint">{t('features.titleNote')}</p>
          <ModelSelect
            id="title-model"
            label={t('features.titleModel')}
            value={draft.title.model}
            options={options}
            placeholder={t('features.modelPlaceholder')}
            missingText={t('features.modelMissing', { model: draft.title.model })}
            disabled={!draft.title.enabled}
            onChange={(value) => patchTitle({ model: value })}
          />
        </div>
      </article>

      <article className="card">
        <div className="card-header">
          <h2>{t('features.memoryTitle')}</h2>
          <Toggle
            id="memory-enabled"
            checked={draft.memory.enabled}
            label={t('features.memoryEnable')}
            onChange={(checked) => patchMemory({ enabled: checked })}
          />
        </div>
        <div className="card-body">
          <p className="field-hint">{t('features.memoryNote')}</p>
          <ModelSelect
            id="memory-model"
            label={t('features.memoryModel')}
            value={draft.memory.model}
            options={options}
            placeholder={t('features.modelPlaceholder')}
            missingText={t('features.modelMissing', { model: draft.memory.model })}
            disabled={!draft.memory.enabled}
            onChange={(value) => patchMemory({ model: value })}
          />
          <fieldset className="feature-fields" disabled={!draft.memory.enabled}>
            <details className="advanced">
              <summary>{t('features.memorySchedule')}</summary>
              <div className="advanced-body">
                <div className="field-grid">
                  <div className="field">
                    <label htmlFor="memory-cooldown">{t('features.memoryCooldown')}</label>
                    <NumberInput
                      id="memory-cooldown"
                      value={draft.memory.cooldownHours}
                      min={0}
                      onChange={(value) => patchMemory({ cooldownHours: value ?? 0 })}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="memory-batch-min-sessions">
                      {t('features.memoryBatchMinSessions')}
                    </label>
                    <NumberInput
                      id="memory-batch-min-sessions"
                      value={draft.memory.batchMinSessions}
                      min={1}
                      step={1}
                      onChange={(value) => patchMemory({ batchMinSessions: value ?? 0 })}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="memory-batch-min-chars">
                      {t('features.memoryBatchMinChars')}
                    </label>
                    <NumberInput
                      id="memory-batch-min-chars"
                      value={draft.memory.batchMinChars}
                      min={1}
                      step={1}
                      onChange={(value) => patchMemory({ batchMinChars: value ?? 0 })}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="memory-batch-max-sessions">
                      {t('features.memoryBatchMaxSessions')}
                    </label>
                    <NumberInput
                      id="memory-batch-max-sessions"
                      value={draft.memory.batchMaxSessions}
                      min={1}
                      step={1}
                      onChange={(value) => patchMemory({ batchMaxSessions: value ?? 0 })}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="memory-batch-max-chars">
                      {t('features.memoryBatchMaxChars')}
                    </label>
                    <NumberInput
                      id="memory-batch-max-chars"
                      value={draft.memory.batchMaxChars}
                      min={1}
                      step={1}
                      onChange={(value) => patchMemory({ batchMaxChars: value ?? 0 })}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="memory-max-interval">{t('features.memoryMaxInterval')}</label>
                    <NumberInput
                      id="memory-max-interval"
                      value={draft.memory.maxIntervalDays}
                      min={0}
                      onChange={(value) => patchMemory({ maxIntervalDays: value ?? 0 })}
                    />
                  </div>
                </div>
              </div>
            </details>
          </fieldset>
        </div>
      </article>

      <article className="card">
        <div className="card-header">
          <h2>{t('features.limitsTitle')}</h2>
        </div>
        <div className="card-body">
          <div className="field-grid">
            <div className="field">
              <label htmlFor="limits-max-tokens">{t('features.limitsMaxTokens')}</label>
              <NumberInput
                id="limits-max-tokens"
                value={draft.limits.maxTokens}
                min={1}
                step={1}
                onChange={(value) =>
                  onChange({ ...draft, limits: { ...draft.limits, maxTokens: value } })
                }
              />
            </div>
            <div className="field">
              <label htmlFor="limits-max-steps">{t('features.limitsMaxSteps')}</label>
              <NumberInput
                id="limits-max-steps"
                value={draft.limits.maxSteps}
                min={1}
                step={1}
                onChange={(value) =>
                  onChange({ ...draft, limits: { ...draft.limits, maxSteps: value } })
                }
              />
            </div>
            <div className="field">
              <label htmlFor="limits-idle-ms">{t('features.limitsIdleMs')}</label>
              <NumberInput
                id="limits-idle-ms"
                value={draft.limits.idleMs}
                min={1}
                step={1}
                onChange={(value) =>
                  onChange({ ...draft, limits: { ...draft.limits, idleMs: value } })
                }
              />
              {draft.limits.idleMs === undefined ? null : (
                <p className="field-hint">
                  {t('features.idleHint', {
                    ms: draft.limits.idleMs,
                    human: formatDuration(draft.limits.idleMs, t),
                  })}
                </p>
              )}
            </div>
          </div>
          <p className="field-hint">{t('features.limitsHint')}</p>
        </div>
      </article>
    </section>
  )
}
