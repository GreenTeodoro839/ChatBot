import clsx from 'clsx'
import type { ModelInfo, ReasoningLevel } from '../../../shared/protocol.js'
import { useTranslate, type TranslationKey } from '../../i18n/index.js'
import type { ThinkingState } from '../../services/capabilities.js'
import { chooseThinkingLevel, setThinking } from '../../services/settings.js'
import { IconChevronDownOutline14, IconThinkOutline14 } from '../base/icons.js'
import { Menu, type MenuOption } from '../base/Menu.js'
import { Tooltip } from '../base/Tooltip.js'
import styles from './ChatInput.module.css'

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
 * 直接罗列出来不符合直觉。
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
 * 多档位模型的深度思考控件：胶囊主体一键开关，右侧箭头选择档位。
 * 胶囊文字保持「深度思考」，生效档位不是模型默认档位时追加档位名；
 * 窄屏折叠成图标后由 tooltip 说明当前档位。
 */
export const ThinkingPicker = ({ model, state }: { model: ModelInfo; state: ThinkingState }) => {
  const t = useTranslate()
  const current = levelLabel(t, state.reasoning)
  const label =
    state.level && state.level !== model.levels[0]
      ? `${t('thinkingSwitch')} · ${levelLabel(t, state.level)}`
      : t('thinkingSwitch')
  const tooltip = t('thinkingLevelCurrent', { level: current })
  const options = levelOptions(t, model, state.reasoning)

  return (
    <Menu options={options} side="top" maxHeight={320}>
      {({ open, toggle }) => (
        <Tooltip content={open ? '' : tooltip} showOnNarrow>
          <div className={clsx(styles.toggle, styles.splitToggle, state.on && styles.selected)}>
            <button
              type="button"
              className={styles.splitMain}
              aria-label={`${t('thinkingSwitch')} · ${current}`}
              aria-pressed={state.on}
              disabled={state.locked === 'forced'}
              onClick={() => {
                if (open) {
                  toggle()
                }
                setThinking(!state.on)
              }}
            >
              <IconThinkOutline14 />
              <span className={styles.toggleLabel}>{label}</span>
            </button>
            <button
              type="button"
              className={styles.splitArrow}
              aria-label={t('thinkingLevelPicker')}
              aria-haspopup="menu"
              aria-expanded={open}
              onClick={toggle}
            >
              <IconChevronDownOutline14 />
            </button>
          </div>
        </Tooltip>
      )}
    </Menu>
  )
}
