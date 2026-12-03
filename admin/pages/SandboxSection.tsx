import { NumberInput } from '../components/NumberInput.js'
import { useAdminI18n } from '../i18n.js'
import type { SandboxDraft } from '../types.js'
import { formatDuration } from '../utils.js'

type SandboxSectionProps = {
  sandbox: SandboxDraft
  onChange: (sandbox: SandboxDraft) => void
}

export const SandboxSection = ({ sandbox, onChange }: SandboxSectionProps) => {
  const { t } = useAdminI18n()
  const patch = (values: Partial<SandboxDraft>): void => onChange({ ...sandbox, ...values })

  return (
    <section className="page">
      <div className="page-header">
        <div>
          <h1>{t('sandbox.title')}</h1>
          <p className="page-subtitle">{t('sandbox.subtitle')}</p>
        </div>
      </div>

      <article className="card">
        <div className="card-body">
          <div className="field-grid">
            <div className="field">
              <label htmlFor="sandbox-image">{t('sandbox.image')}</label>
              <input
                id="sandbox-image"
                className="input code"
                value={sandbox.image}
                placeholder={t('sandbox.imageHint')}
                onChange={(event) => patch({ image: event.target.value })}
              />
            </div>
            <div className="field">
              <label htmlFor="sandbox-memory">{t('sandbox.memoryMb')}</label>
              <NumberInput
                id="sandbox-memory"
                value={sandbox.memoryMb}
                min={1}
                step={1}
                onChange={(value) => patch({ memoryMb: value })}
              />
            </div>
            <div className="field">
              <label htmlFor="sandbox-cpus">{t('sandbox.cpus')}</label>
              <NumberInput
                id="sandbox-cpus"
                value={sandbox.cpus}
                min={0}
                onChange={(value) => patch({ cpus: value })}
              />
            </div>
            <div className="field">
              <label htmlFor="sandbox-pids">{t('sandbox.pidsLimit')}</label>
              <NumberInput
                id="sandbox-pids"
                value={sandbox.pidsLimit}
                min={1}
                step={1}
                onChange={(value) => patch({ pidsLimit: value ?? 0 })}
              />
            </div>
            <div className="field">
              <label htmlFor="sandbox-idle">{t('sandbox.idleMs')}</label>
              <NumberInput
                id="sandbox-idle"
                value={sandbox.idleMs}
                min={1}
                step={1}
                onChange={(value) => patch({ idleMs: value ?? 0 })}
              />
              <p className="field-hint">
                {t('features.idleHint', {
                  ms: sandbox.idleMs,
                  human: formatDuration(sandbox.idleMs, t),
                })}
              </p>
            </div>
          </div>
          <p className="field-hint">{t('sandbox.note')}</p>
        </div>
      </article>
    </section>
  )
}
