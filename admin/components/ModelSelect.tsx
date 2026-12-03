import type { ResolvedModelOption } from '../types.js'

type ModelSelectProps = {
  id: string
  label: string
  value: string
  options: ResolvedModelOption[]
  onChange: (value: string) => void
  placeholder: string
  missingText: string
  disabled?: boolean
}

/** 只列出当前草稿里能解析出的模型名；旧值不在列表里时保留并给出警告。 */
export const ModelSelect = ({
  id,
  label,
  value,
  options,
  onChange,
  placeholder,
  missingText,
  disabled = false,
}: ModelSelectProps) => {
  const missing = value !== '' && !options.some((option) => option.value === value)
  return (
    <div className="field">
      <div className="field-header">
        <label htmlFor={id}>{label}</label>
        {missing ? <span className="badge badge-warn">{missingText}</span> : null}
      </div>
      <select
        id={id}
        className="input"
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">{placeholder}</option>
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
        {missing ? <option value={value}>{value}</option> : null}
      </select>
    </div>
  )
}
