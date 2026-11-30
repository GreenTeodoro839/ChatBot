import clsx from 'clsx'
import styles from './Switch.module.css'

/**
 * 胶囊形开关：轨道 36×20，打开时填充品牌色并右移圆点。
 * 没有可见文字，名称由 aria-label 提供。
 */
export const Switch = ({
  checked,
  disabled = false,
  label,
  onChange,
}: {
  checked: boolean
  disabled?: boolean
  label: string
  onChange: (checked: boolean) => void
}) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    aria-label={label}
    className={clsx(styles.track, checked && styles.checked)}
    disabled={disabled}
    onClick={() => onChange(!checked)}
  >
    <span className={styles.knob} />
  </button>
)
