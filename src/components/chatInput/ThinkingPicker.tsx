import clsx from 'clsx'
import { useCallback, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { ModelInfo, ReasoningLevel } from '../../../shared/protocol.js'
import { useTranslate, type TranslationKey } from '../../i18n/index.js'
import type { ThinkingState } from '../../services/capabilities.js'
import { chooseThinkingLevel, setThinking } from '../../services/settings.js'
import { useAnchoredPosition, useDismiss } from '../base/anchored.js'
import { IconChevronDownOutline14, IconThinkOutline14 } from '../base/icons.js'
import { Menu, type MenuOption } from '../base/Menu.js'
import { Tooltip } from '../base/Tooltip.js'
import styles from './ChatInput.module.css'

/** 界面试验用的三种交互，URL 参数 thinking 切换；缺省或不认识时用 menu */
type ThinkingScheme = 'menu' | 'slider' | 'split'

const readScheme = (): ThinkingScheme => {
  const value = new URLSearchParams(window.location.search).get('thinking')
  return value === 'menu' || value === 'slider' || value === 'split' ? value : 'menu'
}

const LEVEL_KEYS: Record<Exclude<ReasoningLevel, 'off'>, TranslationKey> = {
  minimal: 'thinkingLevelMinimal',
  low: 'thinkingLevelLow',
  medium: 'thinkingLevelMedium',
  high: 'thinkingLevelHigh',
  xhigh: 'thinkingLevelXhigh',
  max: 'thinkingLevelMax',
}

type Translate = ReturnType<typeof useTranslate>

const levelLabel = (t: Translate, level: ReasoningLevel): string =>
  level === 'off' ? t('thinkingLevelOff') : t(LEVEL_KEYS[level])

/** 档位从低到高的顺序 */
const LEVEL_ORDER: readonly ReasoningLevel[] = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]

/**
 * 当前模型支持的档位，从低到高排。后端给的是偏好顺序（默认档位在前），
 * 罗列出来不符合直觉，滑块更不能这么排。
 */
const ascendingLevels = (model: ModelInfo): Exclude<ReasoningLevel, 'off'>[] =>
  [...model.levels].sort((a, b) => LEVEL_ORDER.indexOf(a) - LEVEL_ORDER.indexOf(b))

/** 菜单里的选项：能关的话第一项是关闭，其余只列当前模型支持的档位，从低到高 */
const levelOptions = (t: Translate, model: ModelInfo, reasoning: ReasoningLevel): MenuOption[] => {
  const options: MenuOption[] = []
  if (model.canDisable) {
    options.push({
      key: 'off',
      label: t('thinkingLevelOff'),
      checked: reasoning === 'off',
      onSelect: () => chooseThinkingLevel('off'),
    })
  }
  for (const level of ascendingLevels(model)) {
    options.push({
      key: level,
      label: levelLabel(t, level),
      checked: reasoning === level,
      onSelect: () => chooseThinkingLevel(level),
    })
  }
  return options
}

/**
 * 多档位模型的深度思考控件。胶囊文字保持「深度思考」，生效档位不是模型默认档位时
 * 追加档位名；窄屏折叠后由 tooltip 说明当前档位。
 */
export const ThinkingPicker = ({ model, state }: { model: ModelInfo; state: ThinkingState }) => {
  const t = useTranslate()
  const scheme = readScheme()
  const current = levelLabel(t, state.reasoning)
  const label =
    state.level && state.level !== model.levels[0]
      ? `${t('thinkingSwitch')} · ${levelLabel(t, state.level)}`
      : t('thinkingSwitch')
  const tooltip = t('thinkingLevelCurrent', { level: current })
  const ariaLabel = `${t('thinkingSwitch')} · ${current}`

  if (scheme === 'slider') {
    return <ThinkingSlider model={model} state={state} label={label} />
  }

  const options = levelOptions(t, model, state.reasoning)

  if (scheme === 'split') {
    return (
      <Menu options={options} side="top" maxHeight={320}>
        {({ open, toggle }) => (
          <Tooltip content={open ? '' : tooltip} showOnNarrow>
            <div className={clsx(styles.toggle, styles.splitToggle, state.on && styles.selected)}>
              <SplitButton
                disabled={state.locked === 'forced'}
                aria-label={ariaLabel}
                aria-pressed={state.on}
                onClick={() => {
                  if (open) {
                    toggle()
                  }
                  setThinking(!state.on)
                }}
              >
                <IconThinkOutline14 />
                <span className={styles.toggleLabel}>{label}</span>
              </SplitButton>
              <SplitButton
                arrow
                aria-label={t('thinkingLevelPicker')}
                aria-haspopup="menu"
                aria-expanded={open}
                onClick={toggle}
              >
                <IconChevronDownOutline14 />
              </SplitButton>
            </div>
          </Tooltip>
        )}
      </Menu>
    )
  }

  return (
    <Menu options={options} side="top" maxHeight={320}>
      {({ open, toggle }) => (
        <Tooltip content={open ? '' : tooltip} showOnNarrow>
          <button
            type="button"
            className={clsx(styles.toggle, state.on && styles.selected)}
            aria-label={ariaLabel}
            aria-haspopup="menu"
            aria-expanded={open}
            onClick={toggle}
          >
            <IconThinkOutline14 />
            <span className={styles.toggleLabel}>{label}</span>
          </button>
        </Tooltip>
      )}
    </Menu>
  )
}

/** 分段胶囊里的主体和箭头，行为同普通按钮，样式由外层胶囊统一 */
const SplitButton = ({
  arrow = false,
  children,
  ...props
}: {
  arrow?: boolean
  children: ReactNode
} & ButtonHTMLAttributes<HTMLButtonElement>) => (
  <button type="button" className={arrow ? styles.splitArrow : styles.splitMain} {...props}>
    {children}
  </button>
)

/** 滑块方案：停靠点从左到右是关闭（能关的话）和各档位，拖动立即生效 */
const ThinkingSlider = ({
  model,
  state,
  label,
}: {
  model: ModelInfo
  state: ThinkingState
  label: string
}) => {
  const t = useTranslate()
  const [open, setOpen] = useState(false)
  const trackRef = useRef<HTMLDivElement | null>(null)
  const dragging = useRef(false)
  const { anchorRef, floatingRef, position } = useAnchoredPosition<HTMLSpanElement, HTMLDivElement>(
    open,
    { side: 'top', align: 'start', alignOffset: -5, offset: 4 }
  )
  useDismiss(open, [anchorRef, floatingRef], () => setOpen(false))

  const levels = ascendingLevels(model)
  const stops: ReasoningLevel[] = model.canDisable ? ['off', ...levels] : levels
  const index = Math.max(0, stops.indexOf(state.reasoning))
  const offset = `${(index / (stops.length - 1)) * 100}%`

  // 浮层挂载时把焦点交给滑块，方向键可以直接调
  const focusTrack = useCallback((node: HTMLDivElement | null) => {
    trackRef.current = node
    node?.focus({ preventScroll: true })
  }, [])

  const pick = (clientX: number) => {
    const track = trackRef.current
    if (!track) {
      return
    }
    const rect = track.getBoundingClientRect()
    const ratio = rect.width > 0 ? (clientX - rect.left) / rect.width : 0
    const next = Math.round(Math.max(0, Math.min(1, ratio)) * (stops.length - 1))
    if (stops[next] !== state.reasoning) {
      chooseThinkingLevel(stops[next])
    }
  }

  const move = (step: number) => {
    const next = Math.max(0, Math.min(stops.length - 1, index + step))
    if (next !== index) {
      chooseThinkingLevel(stops[next])
    }
  }

  return (
    <>
      <span ref={anchorRef} className={styles.sliderTrigger}>
        <Tooltip
          content={open ? '' : t('thinkingLevelCurrent', { level: levelLabel(t, state.reasoning) })}
          showOnNarrow
        >
          <button
            type="button"
            className={clsx(styles.toggle, state.on && styles.selected)}
            aria-label={`${t('thinkingSwitch')} · ${levelLabel(t, state.reasoning)}`}
            aria-haspopup="dialog"
            aria-expanded={open}
            onClick={() => setOpen((value) => !value)}
          >
            <IconThinkOutline14 />
            <span className={styles.toggleLabel}>{label}</span>
          </button>
        </Tooltip>
      </span>
      {open
        ? createPortal(
            <div
              ref={floatingRef}
              className={styles.sliderPopover}
              style={position ?? { top: 0, left: 0, visibility: 'hidden' }}
            >
              <div
                ref={focusTrack}
                className={styles.sliderTrackWrap}
                role="slider"
                tabIndex={0}
                aria-label={t('thinkingLevelPicker')}
                aria-valuemin={0}
                aria-valuemax={stops.length - 1}
                aria-valuenow={index}
                aria-valuetext={levelLabel(t, stops[index])}
                // 轨道两侧各留半个标签的宽度，让滑钮和下方标签的中心对齐
                style={{
                  paddingLeft: `${50 / stops.length}%`,
                  paddingRight: `${50 / stops.length}%`,
                }}
                onPointerDown={(event) => {
                  if (event.button !== 0) {
                    return
                  }
                  event.preventDefault()
                  event.currentTarget.focus({ preventScroll: true })
                  event.currentTarget.setPointerCapture(event.pointerId)
                  dragging.current = true
                  pick(event.clientX)
                }}
                onPointerMove={(event) => {
                  if (dragging.current) {
                    pick(event.clientX)
                  }
                }}
                onPointerUp={() => {
                  dragging.current = false
                }}
                onPointerCancel={() => {
                  dragging.current = false
                }}
                onKeyDown={(event) => {
                  if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
                    event.preventDefault()
                    move(-1)
                  } else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
                    event.preventDefault()
                    move(1)
                  } else if (event.key === 'Home') {
                    event.preventDefault()
                    move(-index)
                  } else if (event.key === 'End') {
                    event.preventDefault()
                    move(stops.length - 1 - index)
                  }
                }}
              >
                <div className={styles.sliderTrack}>
                  <div className={styles.sliderFill} style={{ width: offset }} />
                  {stops.map((level, stopIndex) => (
                    <span
                      key={level}
                      className={clsx(
                        styles.sliderStop,
                        stopIndex <= index && styles.sliderStopPassed
                      )}
                      style={{ left: `${(stopIndex / (stops.length - 1)) * 100}%` }}
                    />
                  ))}
                  <span className={styles.sliderThumb} style={{ left: offset }} />
                </div>
              </div>
              <div
                className={styles.sliderLabels}
                style={{ gridTemplateColumns: `repeat(${stops.length}, minmax(0, 1fr))` }}
              >
                {stops.map((level, stopIndex) => (
                  <span
                    key={level}
                    className={clsx(
                      styles.sliderLabel,
                      stopIndex === index && styles.sliderLabelActive
                    )}
                  >
                    {levelLabel(t, level)}
                  </span>
                ))}
              </div>
            </div>,
            document.body
          )
        : null}
    </>
  )
}
