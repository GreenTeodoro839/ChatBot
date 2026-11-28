import clsx from 'clsx'
import { useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useAnchoredPosition, useDismiss, type Side } from './anchored.js'
import { IconCheckOutline16 } from './icons.js'
import styles from './Menu.module.css'

export type MenuOption = {
  key: string
  label: string
  icon?: ReactNode
  danger?: boolean
  disabled?: boolean
  /** 选项下方的一行说明，例如不可用的原因 */
  description?: string
  /** 当前选中的项，右侧显示对勾 */
  checked?: boolean
  onSelect: () => void
}

export type MenuGroup = {
  key: string
  /** 分组标题，例如供应商名称 */
  label?: string
  options: MenuOption[]
}

/**
 * 点击触发；默认向下展开，也可以按触发元素的位置改成向上。
 * maxHeight 给出时菜单在视口剩余空间内收缩并滚动；点外部或 Esc 关闭。
 */
export const Menu = ({
  options = [],
  groups,
  side = 'bottom',
  maxHeight,
  onOpenChange,
  children,
}: {
  options?: MenuOption[]
  groups?: MenuGroup[]
  side?: Side
  maxHeight?: number
  /** 展开状态变化时通知调用方，例如让触发元素在菜单打开期间保持可见 */
  onOpenChange?: (open: boolean) => void
  children: (props: { open: boolean; toggle: () => void }) => ReactNode
}) => {
  const [open, setOpen] = useState(false)
  const changeOpen = (next: boolean) => {
    setOpen(next)
    onOpenChange?.(next)
  }
  const close = () => changeOpen(false)
  // 左侧对齐并再左移 5px，让菜单文字与触发元素图标对齐
  const { anchorRef, floatingRef, position } = useAnchoredPosition<HTMLSpanElement, HTMLDivElement>(
    open,
    { side, align: 'start', alignOffset: -5, offset: 4, maxHeight }
  )
  useDismiss(open, [anchorRef, floatingRef], close)

  const renderOption = (option: MenuOption) => (
    <div
      key={option.key}
      role="menuitem"
      aria-disabled={option.disabled || undefined}
      className={clsx(
        styles.option,
        option.danger && styles.danger,
        option.disabled && styles.disabled
      )}
      onClick={() => {
        if (option.disabled) {
          return
        }
        changeOpen(false)
        option.onSelect()
      }}
    >
      {option.icon ? <span className={styles.icon}>{option.icon}</span> : null}
      <span className={styles.optionText}>
        <span className={styles.optionLabel}>{option.label}</span>
        {option.description ? (
          <span className={styles.optionDescription}>{option.description}</span>
        ) : null}
      </span>
      {option.checked ? (
        <span className={styles.check}>
          <IconCheckOutline16 />
        </span>
      ) : null}
    </div>
  )

  return (
    <>
      <span ref={anchorRef} className={styles.anchor}>
        {children({ open, toggle: () => changeOpen(!open) })}
      </span>
      {open
        ? createPortal(
            <div
              ref={floatingRef}
              className={styles.menu}
              style={position ?? undefined}
              role="menu"
            >
              {groups
                ? groups.map((group) => (
                    <div key={group.key} className={styles.group}>
                      {group.label ? <div className={styles.groupLabel}>{group.label}</div> : null}
                      {group.options.map(renderOption)}
                    </div>
                  ))
                : options.map(renderOption)}
            </div>,
            document.body
          )
        : null}
    </>
  )
}
