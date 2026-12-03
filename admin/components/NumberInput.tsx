import { useEffect, useState } from 'react'

/** 数字输入框：保留用户正在输入的文本，解析成数字后再交给上层。 */

type NumberInputProps = {
  id?: string
  value: number | undefined
  onChange: (value: number | undefined) => void
  placeholder?: string
  min?: number
  max?: number
  step?: number | 'any'
  disabled?: boolean
  className?: string
}

export const NumberInput = ({
  id,
  value,
  onChange,
  placeholder,
  min,
  max,
  step = 'any',
  disabled = false,
  className,
}: NumberInputProps) => {
  const [text, setText] = useState(value === undefined ? '' : String(value))
  const [focused, setFocused] = useState(false)

  // 失焦或外部重置（放弃更改、保存）时，重新用真实值格式化
  useEffect(() => {
    if (!focused) {
      setText(value === undefined ? '' : String(value))
    }
  }, [value, focused])

  return (
    <input
      id={id}
      className={className === undefined ? 'input' : `input ${className}`}
      type="number"
      inputMode="decimal"
      value={text}
      placeholder={placeholder}
      min={min}
      max={max}
      step={step}
      disabled={disabled}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onChange={(event) => {
        const next = event.target.value
        setText(next)
        const trimmed = next.trim()
        if (trimmed === '') {
          onChange(undefined)
          return
        }
        const parsed = Number(trimmed)
        if (Number.isFinite(parsed)) {
          onChange(parsed)
        }
      }}
    />
  )
}
