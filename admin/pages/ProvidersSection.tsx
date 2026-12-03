import { useState } from 'react'
import type { ChangeEvent } from 'react'
import { adminApi } from '../api.js'
import {
  createModelFromBuiltin,
  createModelFromDiscovered,
  createProviderFromPreset,
  emptyModelDraft,
  normalizeSecretInput,
  parseJsonRecordText,
  parseThinkingMapText,
  providerDisplayName,
  providerTestInput,
  resolvedModelName,
} from '../draft.js'
import { useAdminI18n } from '../i18n.js'
import { JsonTextarea } from '../components/JsonTextarea.js'
import { NumberInput } from '../components/NumberInput.js'
import { SecretField } from '../components/SecretField.js'
import type {
  CatalogResponse,
  CuratedPreset,
  DiscoveredModel,
  ModelDraft,
  ModelInput,
  ProviderDraft,
  TestConnectionResponse,
} from '../types.js'
import { messageOf } from '../utils.js'

type ProvidersSectionProps = {
  providers: ProviderDraft[]
  catalog: CatalogResponse
  onChange: (providers: ProviderDraft[]) => void
}

type BuiltinModel = CatalogResponse['builtinProviders'][number]['models'][number]

type TestState =
  | { status: 'pending' }
  | { status: 'result'; result: TestConnectionResponse }
  | { status: 'error'; message: string }

type PanelKind = 'none' | 'builtin' | 'discover'

const setModelInput = (model: ModelDraft, input: ModelInput, checked: boolean): ModelDraft => {
  const present = new Set(model.input)
  if (checked) {
    present.add(input)
  } else {
    present.delete(input)
  }
  return {
    ...model,
    input: (['text', 'image'] as const).filter((item) => present.has(item)),
  }
}

export const ProvidersSection = ({ providers, catalog, onChange }: ProvidersSectionProps) => {
  const { t } = useAdminI18n()

  const addPreset = (preset: CuratedPreset): void => {
    onChange([
      ...providers,
      createProviderFromPreset(
        preset,
        providers.map((provider) => provider.id)
      ),
    ])
  }

  return (
    <section className="page">
      <div className="page-header">
        <div>
          <h1>{t('providers.title')}</h1>
          <p className="page-subtitle">{t('providers.subtitle')}</p>
        </div>
      </div>

      <article className="card">
        <div className="card-header">
          <h2>{t('providers.addFromPreset')}</h2>
        </div>
        <div className="card-body">
          <div className="preset-grid">
            {catalog.curatedPresets.map((preset) => (
              <button
                key={preset.key}
                type="button"
                className="preset-button"
                title={preset.note ?? ''}
                onClick={() => addPreset(preset)}
              >
                <span className="preset-label">{preset.label}</span>
                <span className="preset-meta">{preset.api}</span>
              </button>
            ))}
          </div>
          {providers.length === 0 ? <p className="field-hint">{t('providers.empty')}</p> : null}
        </div>
      </article>

      {providers.map((provider, index) => (
        <ProviderCard
          key={provider.key}
          provider={provider}
          index={index}
          catalog={catalog}
          onChange={(next) =>
            onChange(providers.map((item, itemIndex) => (itemIndex === index ? next : item)))
          }
          onDelete={() => onChange(providers.filter((_, itemIndex) => itemIndex !== index))}
        />
      ))}
    </section>
  )
}

type ProviderCardProps = {
  provider: ProviderDraft
  index: number
  catalog: CatalogResponse
  onChange: (provider: ProviderDraft) => void
  onDelete: () => void
}

const ProviderCard = ({ provider, index, catalog, onChange, onDelete }: ProviderCardProps) => {
  const { t } = useAdminI18n()
  const [panel, setPanel] = useState<PanelKind>('none')
  const [tests, setTests] = useState<Record<string, TestState>>({})

  const providerCompat = parseJsonRecordText(provider.compatText, t('providers.compat'), t)
  const apiOptions = catalog.supportedApis.includes(provider.api)
    ? catalog.supportedApis
    : [provider.api, ...catalog.supportedApis]

  const patch = (values: Partial<ProviderDraft>): void => onChange({ ...provider, ...values })

  const addModel = (model: ModelDraft): void => patch({ models: [...provider.models, model] })

  const updateModel = (modelKey: string, next: ModelDraft): void => {
    setTests((previous) => {
      const kept: Record<string, TestState> = {}
      for (const [key, value] of Object.entries(previous)) {
        if (key !== modelKey) {
          kept[key] = value
        }
      }
      return kept
    })
    patch({ models: provider.models.map((model) => (model.key === modelKey ? next : model)) })
  }

  const removeModel = (modelKey: string): void => {
    patch({ models: provider.models.filter((model) => model.key !== modelKey) })
  }

  const runTest = async (model: ModelDraft): Promise<void> => {
    const id = model.id.trim()
    if (id === '') {
      setTests((previous) => ({
        ...previous,
        [model.key]: { status: 'error', message: t('providers.testMissingId') },
      }))
      return
    }
    setTests((previous) => ({ ...previous, [model.key]: { status: 'pending' } }))
    try {
      const result = await adminApi.testProvider({
        provider: providerTestInput(provider, model),
        modelId: id,
      })
      setTests((previous) => ({ ...previous, [model.key]: { status: 'result', result } }))
    } catch (error) {
      setTests((previous) => ({
        ...previous,
        [model.key]: { status: 'error', message: messageOf(error) },
      }))
    }
  }

  const togglePanel = (next: PanelKind): void => {
    setPanel((current) => (current === next ? 'none' : next))
  }

  return (
    <article className="card provider-card">
      <div className="card-header provider-header">
        <div className="provider-title">
          <span className="provider-index">#{index + 1}</span>
          <h2>{providerDisplayName(provider, index)}</h2>
          <span className="badge badge-muted">{provider.api}</span>
        </div>
        <button type="button" className="button danger small" onClick={onDelete}>
          {t('providers.deleteProvider')}
        </button>
      </div>
      <div className="card-body">
        <div className="field-grid">
          <div className="field">
            <label htmlFor={`${provider.key}-id`}>{t('providers.id')}</label>
            <input
              id={`${provider.key}-id`}
              className="input code"
              value={provider.id}
              onChange={(event) => patch({ id: event.target.value })}
            />
          </div>
          <div className="field">
            <label htmlFor={`${provider.key}-name`}>{t('providers.name')}</label>
            <input
              id={`${provider.key}-name`}
              className="input"
              value={provider.name}
              onChange={(event) => patch({ name: event.target.value })}
            />
          </div>
          <div className="field">
            <label htmlFor={`${provider.key}-api`}>{t('providers.api')}</label>
            <select
              id={`${provider.key}-api`}
              className="input"
              value={provider.api}
              onChange={(event) => patch({ api: event.target.value })}
            >
              {apiOptions.map((api) => (
                <option key={api} value={api}>
                  {api}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor={`${provider.key}-base-url`}>{t('providers.baseUrl')}</label>
            <input
              id={`${provider.key}-base-url`}
              className="input code"
              value={provider.baseUrl}
              onChange={(event) => patch({ baseUrl: event.target.value })}
            />
          </div>
        </div>
        <p className="field-hint">{t('providers.renameHint')}</p>

        <SecretField
          id={`${provider.key}-api-key`}
          label={t('providers.apiKey')}
          view={provider.apiKey}
          value={provider.apiKeyInput}
          onChange={(value) => patch({ apiKeyInput: value })}
        />

        <div className="subsection">
          <div className="subsection-header">
            <h3>{t('providers.models')}</h3>
            <div className="button-row">
              <button
                type="button"
                className="button secondary small"
                onClick={() => togglePanel('builtin')}
              >
                {t('providers.addBuiltin')}
              </button>
              <button
                type="button"
                className="button secondary small"
                onClick={() => togglePanel('discover')}
              >
                {t('providers.discover')}
              </button>
              <button
                type="button"
                className="button secondary small"
                onClick={() => addModel(emptyModelDraft())}
              >
                {t('providers.addManual')}
              </button>
            </div>
          </div>

          {panel === 'builtin' ? (
            <BuiltinPicker
              provider={provider}
              catalog={catalog}
              onAdd={(model) => addModel(createModelFromBuiltin(model.id))}
            />
          ) : null}

          {panel === 'discover' ? (
            <DiscoverPanel
              provider={provider}
              onAdd={(model) => addModel(createModelFromDiscovered(model))}
              onAddAll={(models) => {
                if (models.length > 0) {
                  patch({
                    models: [...provider.models, ...models.map(createModelFromDiscovered)],
                  })
                }
              }}
            />
          ) : null}

          {provider.models.length === 0 ? (
            <p className="empty-note">{t('providers.noModels')}</p>
          ) : (
            <div className="model-list">
              {provider.models.map((model) => (
                <ModelRow
                  key={model.key}
                  model={model}
                  provider={provider}
                  resolvedName={resolvedModelName(catalog, provider, model)}
                  test={tests[model.key]}
                  onChange={(next) => updateModel(model.key, next)}
                  onDelete={() => removeModel(model.key)}
                  onTest={() => void runTest(model)}
                />
              ))}
            </div>
          )}
        </div>

        <details className="advanced">
          <summary>{t('providers.providerAdvanced')}</summary>
          <div className="advanced-body">
            <JsonTextarea
              id={`${provider.key}-compat`}
              label={`${t('providers.compat')}`}
              value={provider.compatText}
              onChange={(value) => patch({ compatText: value })}
              error={providerCompat.error}
            />
          </div>
        </details>
      </div>
    </article>
  )
}

type ModelRowProps = {
  model: ModelDraft
  provider: ProviderDraft
  resolvedName: string
  test: TestState | undefined
  onChange: (model: ModelDraft) => void
  onDelete: () => void
  onTest: () => void
}

const ModelRow = ({
  model,
  provider,
  resolvedName,
  test,
  onChange,
  onDelete,
  onTest,
}: ModelRowProps) => {
  const { t } = useAdminI18n()
  const thinking = parseThinkingMapText(model.thinkingLevelMapText, t('providers.thinkingMap'), t)
  const compat = parseJsonRecordText(model.compatText, t('providers.compat'), t)
  const patch = (values: Partial<ModelDraft>): void => onChange({ ...model, ...values })

  const reasoningValue = model.reasoning === null ? 'default' : model.reasoning ? 'on' : 'off'
  const changeReasoning = (event: ChangeEvent<HTMLSelectElement>): void => {
    const value = event.target.value
    patch({ reasoning: value === 'default' ? null : value === 'on' })
  }

  return (
    <div className="model-row">
      <div className="model-main">
        <div className="field">
          <label htmlFor={`${model.key}-id`}>{t('providers.modelId')}</label>
          <input
            id={`${model.key}-id`}
            className="input code"
            value={model.id}
            placeholder={t('providers.modelPlaceholder')}
            onChange={(event) => patch({ id: event.target.value })}
          />
        </div>
        <div className="field">
          <label htmlFor={`${model.key}-name`}>{t('providers.modelName')}</label>
          <input
            id={`${model.key}-name`}
            className="input"
            value={model.name}
            placeholder={t('providers.modelNamePlaceholder', {
              name: resolvedName === '' ? provider.id : resolvedName,
            })}
            onChange={(event) => patch({ name: event.target.value })}
          />
        </div>
        <div className="model-actions">
          <button
            type="button"
            className="button secondary small"
            disabled={test?.status === 'pending'}
            onClick={onTest}
          >
            {test?.status === 'pending' ? t('providers.testing') : t('providers.test')}
          </button>
          <button type="button" className="button ghost small danger-text" onClick={onDelete}>
            {t('providers.deleteModel')}
          </button>
        </div>
      </div>

      {test === undefined ? null : test.status === 'pending' ? (
        <p className="test-line">
          <span className="badge badge-info">{t('providers.testing')}</span>
        </p>
      ) : test.status === 'error' ? (
        <p className="test-line">
          <span className="badge badge-danger">{t('providers.testFailed')}</span>
          <span className="test-detail">{test.message}</span>
        </p>
      ) : test.result.ok ? (
        <p className="test-line">
          <span className="badge badge-ok">
            {t('providers.testOk', { ms: test.result.latencyMs })}
          </span>
          <span className="test-detail">{test.result.replyPreview}</span>
        </p>
      ) : (
        <p className="test-line">
          <span className="badge badge-danger">{t('providers.testFailed')}</span>
          <span className="test-detail">{test.result.error}</span>
        </p>
      )}

      <details className="advanced">
        <summary>{t('providers.advanced')}</summary>
        <div className="advanced-body">
          <div className="field-grid">
            <div className="field">
              <label htmlFor={`${model.key}-reasoning`}>{t('providers.reasoning')}</label>
              <select
                id={`${model.key}-reasoning`}
                className="input"
                value={reasoningValue}
                onChange={changeReasoning}
              >
                <option value="default">{t('providers.reasoningDefault')}</option>
                <option value="on">{t('providers.reasoningOn')}</option>
                <option value="off">{t('providers.reasoningOff')}</option>
              </select>
            </div>
            <div className="field">
              <span className="field-label">{t('providers.input')}</span>
              <div className="checkbox-row">
                <label className="checkbox">
                  <input
                    type="checkbox"
                    checked={model.input.includes('text')}
                    onChange={(event) =>
                      onChange(setModelInput(model, 'text', event.target.checked))
                    }
                  />
                  {t('providers.inputText')}
                </label>
                <label className="checkbox">
                  <input
                    type="checkbox"
                    checked={model.input.includes('image')}
                    onChange={(event) =>
                      onChange(setModelInput(model, 'image', event.target.checked))
                    }
                  />
                  {t('providers.inputImage')}
                </label>
              </div>
            </div>
            <div className="field">
              <label htmlFor={`${model.key}-context-window`}>{t('providers.contextWindow')}</label>
              <NumberInput
                id={`${model.key}-context-window`}
                value={model.contextWindow}
                min={1}
                step={1}
                onChange={(value) => patch({ contextWindow: value })}
              />
            </div>
            <div className="field">
              <label htmlFor={`${model.key}-max-tokens`}>{t('providers.maxTokens')}</label>
              <NumberInput
                id={`${model.key}-max-tokens`}
                value={model.maxTokens}
                min={1}
                step={1}
                onChange={(value) => patch({ maxTokens: value })}
              />
            </div>
          </div>

          <JsonTextarea
            id={`${model.key}-thinking-map`}
            label={t('providers.thinkingMap')}
            value={model.thinkingLevelMapText}
            rows={5}
            onChange={(value) => patch({ thinkingLevelMapText: value })}
            error={thinking.error}
          />
          <JsonTextarea
            id={`${model.key}-compat`}
            label={t('providers.compat')}
            value={model.compatText}
            onChange={(value) => patch({ compatText: value })}
            error={compat.error}
          />

          <div className="field">
            <label className="checkbox">
              <input
                type="checkbox"
                checked={model.costEnabled}
                onChange={(event) => patch({ costEnabled: event.target.checked })}
              />
              {t('providers.costEnable')}
            </label>
            {model.costEnabled ? (
              <div className="field-grid field-grid-four cost-grid">
                <div className="field">
                  <label htmlFor={`${model.key}-cost-input`}>{t('providers.costInput')}</label>
                  <NumberInput
                    id={`${model.key}-cost-input`}
                    value={model.cost.input}
                    min={0}
                    onChange={(value) => patch({ cost: { ...model.cost, input: value ?? 0 } })}
                  />
                </div>
                <div className="field">
                  <label htmlFor={`${model.key}-cost-output`}>{t('providers.costOutput')}</label>
                  <NumberInput
                    id={`${model.key}-cost-output`}
                    value={model.cost.output}
                    min={0}
                    onChange={(value) => patch({ cost: { ...model.cost, output: value ?? 0 } })}
                  />
                </div>
                <div className="field">
                  <label htmlFor={`${model.key}-cost-cache-read`}>
                    {t('providers.costCacheRead')}
                  </label>
                  <NumberInput
                    id={`${model.key}-cost-cache-read`}
                    value={model.cost.cacheRead}
                    min={0}
                    onChange={(value) => patch({ cost: { ...model.cost, cacheRead: value ?? 0 } })}
                  />
                </div>
                <div className="field">
                  <label htmlFor={`${model.key}-cost-cache-write`}>
                    {t('providers.costCacheWrite')}
                  </label>
                  <NumberInput
                    id={`${model.key}-cost-cache-write`}
                    value={model.cost.cacheWrite}
                    min={0}
                    onChange={(value) => patch({ cost: { ...model.cost, cacheWrite: value ?? 0 } })}
                  />
                </div>
              </div>
            ) : null}
          </div>
        </div>
      </details>
    </div>
  )
}

type BuiltinPickerProps = {
  provider: ProviderDraft
  catalog: CatalogResponse
  onAdd: (model: BuiltinModel) => void
}

const BuiltinPicker = ({ provider, catalog, onAdd }: BuiltinPickerProps) => {
  const { t } = useAdminI18n()
  const [search, setSearch] = useState('')
  const query = search.trim().toLowerCase()
  const matching = catalog.builtinProviders.find((item) => item.id === provider.id.trim())
  const matchesQuery = (model: BuiltinModel): boolean =>
    query === '' ||
    model.id.toLowerCase().includes(query) ||
    model.name.toLowerCase().includes(query)
  const matchingModels = matching === undefined ? [] : matching.models.filter(matchesQuery)
  const otherGroups =
    query === ''
      ? []
      : catalog.builtinProviders
          .filter((item) => item.id !== matching?.id)
          .map((item) => ({ provider: item, models: item.models.filter(matchesQuery) }))
          .filter((group) => group.models.length > 0)

  const added = (id: string): boolean => provider.models.some((model) => model.id.trim() === id)

  return (
    <div className="picker-panel">
      <div className="picker-header">
        <h4>{t('providers.builtinPickerTitle')}</h4>
        <input
          className="input"
          value={search}
          placeholder={t('providers.builtinSearch')}
          onChange={(event) => setSearch(event.target.value)}
        />
      </div>
      {matchingModels.length > 0 ? (
        <div className="picker-group">
          <p className="picker-group-title">{t('providers.builtinMatching')}</p>
          {matchingModels.map((model) => (
            <div key={`${matching?.id ?? ''}-${model.id}`} className="pick-row">
              <span className="pick-name">
                {model.name} <code>{model.id}</code>
              </span>
              <button
                type="button"
                className="button secondary small"
                disabled={added(model.id)}
                onClick={() => onAdd(model)}
              >
                {added(model.id) ? t('providers.added') : t('common.add')}
              </button>
            </div>
          ))}
        </div>
      ) : null}
      {otherGroups.map((group) => (
        <div key={group.provider.id} className="picker-group">
          <p className="picker-group-title">
            {group.provider.id} · {t('providers.builtinAll')}
          </p>
          {group.models.map((model) => (
            <div key={`${group.provider.id}-${model.id}`} className="pick-row">
              <span className="pick-name">
                {model.name} <code>{model.id}</code>
              </span>
              <button
                type="button"
                className="button secondary small"
                disabled={added(model.id)}
                onClick={() => onAdd(model)}
              >
                {added(model.id) ? t('providers.added') : t('common.add')}
              </button>
            </div>
          ))}
        </div>
      ))}
      {matchingModels.length === 0 && otherGroups.length === 0 ? (
        <p className="empty-note">{t('providers.builtinEmpty')}</p>
      ) : null}
    </div>
  )
}

type DiscoverPanelProps = {
  provider: ProviderDraft
  onAdd: (model: DiscoveredModel) => void
  onAddAll: (models: DiscoveredModel[]) => void
}

const DiscoverPanel = ({ provider, onAdd, onAddAll }: DiscoverPanelProps) => {
  const { t } = useAdminI18n()
  const [loading, setLoading] = useState(false)
  const [attempted, setAttempted] = useState(false)
  const [error, setError] = useState('')
  const [models, setModels] = useState<DiscoveredModel[]>([])

  const discover = async (): Promise<void> => {
    setLoading(true)
    setAttempted(true)
    setError('')
    try {
      const apiKey = normalizeSecretInput(provider.apiKeyInput)
      const result = await adminApi.discoverModels({
        api: provider.api.trim(),
        baseUrl: provider.baseUrl.trim(),
        ...(provider.id.trim() === '' ? {} : { providerId: provider.id.trim() }),
        ...(apiKey === undefined ? {} : { apiKey }),
      })
      setModels(result.models)
    } catch (failure) {
      setError(messageOf(failure))
    } finally {
      setLoading(false)
    }
  }

  const added = (id: string): boolean => provider.models.some((model) => model.id.trim() === id)
  const missing = models.filter((model) => !added(model.id))

  return (
    <div className="picker-panel">
      <div className="picker-header">
        <div>
          <h4>{t('providers.discoverTitle')}</h4>
          <p className="field-hint">{t('providers.discoverHint')}</p>
        </div>
        <button
          type="button"
          className="button primary small"
          disabled={loading}
          onClick={() => void discover()}
        >
          {loading ? t('providers.discoverLoading') : t('providers.discoverSubmit')}
        </button>
      </div>
      {error === '' ? null : (
        <p className="field-error">
          {t('providers.discoverError')}: {error}
        </p>
      )}
      {models.length > 0 ? (
        <div className="picker-group">
          <div className="picker-group-header">
            <p className="picker-group-title">
              {t('providers.discoveredCount', { count: models.length })}
            </p>
            <button
              type="button"
              className="button secondary small"
              disabled={missing.length === 0}
              onClick={() => onAddAll(missing)}
            >
              {t('providers.addAll')}
            </button>
          </div>
          {models.map((model) => (
            <div key={model.id} className="pick-row">
              <span className="pick-name">
                {model.name === undefined ? model.id : `${model.name} `}
                {model.name === undefined ? null : <code>{model.id}</code>}
              </span>
              <button
                type="button"
                className="button secondary small"
                disabled={added(model.id)}
                onClick={() => onAdd(model)}
              >
                {added(model.id) ? t('providers.added') : t('common.add')}
              </button>
            </div>
          ))}
        </div>
      ) : null}
      {attempted && !loading && models.length === 0 && error === '' ? (
        <p className="empty-note">{t('providers.discoverEmpty')}</p>
      ) : null}
    </div>
  )
}
