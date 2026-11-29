import clsx from 'clsx'
import { useTranslate } from '../../i18n/index.js'
import { setDefaultModel } from '../../services/settings.js'
import { useCapabilities, useSelectedModel } from '../../services/capabilities.js'
import { IconModelOutline14 } from '../base/icons.js'
import { Menu, type MenuGroup } from '../base/Menu.js'
import styles from './ChatInput.module.css'

/**
 * 模型选择：和其它两个开关同样的胶囊按钮，菜单按供应商分组、向上展开。
 * 菜单在输入框底部，限制高度并允许滚动，避免超出视口。
 */
export const ModelPicker = () => {
  const t = useTranslate()
  const models = useCapabilities((state) => state.models)
  const selected = useSelectedModel()
  const groups: MenuGroup[] =
    models?.providers.map((provider) => ({
      key: provider.name,
      label: provider.name,
      options: provider.models.map((model) => ({
        key: `${provider.name}\u0000${model.name}`,
        label: model.name,
        icon: <IconModelOutline14 />,
        disabled: !model.available,
        description: model.available ? undefined : t('modelUnavailableReason'),
        checked: selected?.provider === provider.name && selected?.name === model.name,
        onSelect: () => setDefaultModel({ provider: provider.name, name: model.name }),
      })),
    })) ?? []

  return (
    <Menu groups={groups} side="top" maxHeight={320}>
      {({ open, toggle }) => (
        <button
          type="button"
          className={clsx(styles.toggle, open && styles.selected)}
          aria-label={selected ? `${t('modelPicker')}：${selected.name}` : t('modelPicker')}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={toggle}
        >
          <IconModelOutline14 />
          <span className={styles.toggleLabel}>{selected?.name ?? t('modelPicker')}</span>
        </button>
      )}
    </Menu>
  )
}
