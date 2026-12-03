type JsonTextareaProps = {
  id: string
  label: string
  value: string
  onChange: (value: string) => void
  error?: string
  hint?: string
  rows?: number
  disabled?: boolean
}

/** JSON 文本框，解析错误由上层计算后传进来显示在下面。 */
export const JsonTextarea = ({
  id,
  label,
  value,
  onChange,
  error,
  hint,
  rows = 4,
  disabled = false,
}: JsonTextareaProps) => (
  <div className="field">
    <label htmlFor={id}>{label}</label>
    <textarea
      id={id}
      className="input code textarea"
      rows={rows}
      value={value}
      spellCheck={false}
      disabled={disabled}
      onChange={(event) => onChange(event.target.value)}
    />
    {hint === undefined ? null : <p className="field-hint">{hint}</p>}
    {error === undefined ? null : <p className="field-error">{error}</p>}
  </div>
)
