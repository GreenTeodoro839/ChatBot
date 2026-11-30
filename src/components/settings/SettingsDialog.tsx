import clsx from 'clsx'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { MemoryClearScope, MemoryEntry, MemoryResponse } from '../../../shared/protocol.js'
import {
  IconDarkOutline16,
  IconDataOutline16,
  IconDownloadOutline16,
  IconEditOutline16,
  IconFollowsystemOutline16,
  IconLightOutline16,
  IconLoadingOutline16,
  IconSettingsOutline16,
  IconTrashOutline16,
  IconUploadOutline14,
  IconUserOutline16,
} from '../base/icons.js'
import { IconButton } from '../base/IconButton.js'
import {
  BackupError,
  clearHistory,
  exportHistory,
  importHistory,
} from '../../services/chat/backup.js'
import { ApiError } from '../../services/api/client.js'
import {
  addMemory,
  clearMemory,
  deleteMemory,
  distillMemory,
  loadMemory,
  saveMemoryProfile,
  setMemoryEnabled,
  updateMemory,
} from '../../services/memory.js'
import { useChatStore } from '../../services/chat/store.js'
import { formatDate } from '../../utils/format.js'
import { logout, useAuth } from '../../services/auth.js'
import { regionCodes, getRegionName, provinces } from '../../services/location.js'
import {
  isChineseBrowser,
  setLocale,
  setLocation,
  setThemePreference,
  setTtsVoice,
  useSettings,
  type ThemePreference,
} from '../../services/settings.js'
import { useTranslate, type TranslationKey, type TranslationMessage } from '../../i18n/index.js'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { Select } from '../base/Select.js'
import { Switch } from '../base/Switch.js'
import { showToast } from '../base/toastState.js'
import { closeSettings, useSettingsDialog, type SettingsSection } from './settingsDialogState.js'
import styles from './Settings.module.css'

/**
 * 设置弹窗：分「通用设置」（主题、语言、朗读音色、位置、退出登录）、「记忆」与「数据管理」（导入、导出、删除）。
 * 桌面端为居中弹窗、左侧导航；移动端为底部弹层、导航横排在内容上方
 */
export const SettingsDialog = () => {
  const open = useSettingsDialog((state) => state.open)
  const historyImport = useHistoryImport()
  return open ? <SettingsContent historyImport={historyImport} /> : null
}

const sections: { value: SettingsSection; label: TranslationKey; icon: ReactNode }[] = [
  {
    value: 'general',
    label: 'settingDialogAsideGeneralOptionLabel',
    icon: <IconSettingsOutline16 />,
  },
  { value: 'memory', label: 'settingDialogAsideMemoryOptionLabel', icon: <IconUserOutline16 /> },
  { value: 'data', label: 'settingDialogAsideDataOptionLabel', icon: <IconDataOutline16 /> },
]

const SettingsContent = ({
  historyImport,
}: {
  historyImport: ReturnType<typeof useHistoryImport>
}) => {
  const t = useTranslate()
  // 打开时按调用方指定的分组选中，之后在弹窗内切换
  const [section, setSection] = useState(() => useSettingsDialog.getState().section)
  const historyDelete = useHistoryDelete()
  const replacingHistory = useChatStore((state) => state.importingHistory)
  const historyBusy = historyImport.busy || historyDelete.busy || replacingHistory
  return (
    <>
      <Modal
        title={t('settings')}
        closable
        className={styles.dialog}
        mainClassName={styles.dialogMain}
        onClose={() => {
          if (!historyDelete.busy) {
            historyImport.dismiss()
            closeSettings()
          }
        }}
      >
        <div role="tablist" className={styles.navigation}>
          {sections.map((item) => (
            <button
              key={item.value}
              type="button"
              role="tab"
              aria-selected={section === item.value}
              className={clsx(styles.navItem, section === item.value && styles.navItemActive)}
              onClick={() => setSection(item.value)}
            >
              {item.icon}
              {t(item.label)}
            </button>
          ))}
        </div>
        <div role="tabpanel" className={styles.content}>
          {section === 'general' ? (
            <>
              <ThemeSetting />
              <LocaleSetting />
              <TtsVoiceSetting />
              <LocationSetting />
              <LogoutSetting />
            </>
          ) : section === 'memory' ? (
            <MemorySettings />
          ) : (
            <>
              <ImportHistory historyImport={historyImport} disabled={historyBusy} />
              <ExportHistory disabled={historyBusy} />
              <SettingCell
                label={t('deleteAllSessions')}
                status={null}
                action={
                  <Button
                    variant="dangerOutlined"
                    size="m"
                    className={styles.cellButton}
                    disabled={historyBusy}
                    onClick={historyDelete.open}
                  >
                    {t('delete')}
                  </Button>
                }
              />
            </>
          )}
        </div>
      </Modal>
      {historyImport.file ? <ImportConfirm historyImport={historyImport} /> : null}
      {historyDelete.opened ? <DeleteAllConfirm historyDelete={historyDelete} /> : null}
    </>
  )
}

/** 画像来自后端整理的 Markdown：小标题、列表项和普通行分别排版，不在设置里露出标记。 */
const ProfileText = ({ text }: { text: string }) => (
  <div className={styles.memoryProfileView}>
    {text.split('\n').map((line, index) => {
      const heading = /^#{1,6}\s+(.*)$/.exec(line)
      if (heading) {
        return (
          <div key={index} className={styles.memoryProfileHeading}>
            {heading[1]}
          </div>
        )
      }
      const item = /^[-*]\s+(.*)$/.exec(line)
      if (item) {
        return (
          <div key={index} className={styles.memoryProfileItem}>
            {item[1]}
          </div>
        )
      }
      return line.trim() ? (
        <div key={index} className={styles.memoryProfileLine}>
          {line}
        </div>
      ) : null
    })}
  </div>
)

/**
 * 记忆：顶部是总开关和清除，下面分「固定设定」（手动列表）与「AI 对我的印象」（动态画像）。
 * 关闭总开关时两块置灰但仍可查看，写入类操作先禁用。
 */
const MemorySettings = () => {
  const t = useTranslate()
  const [memory, setMemory] = useState<MemoryResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [toggling, setToggling] = useState(false)
  const [toggleError, setToggleError] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [adding, setAdding] = useState(false)
  const [addError, setAddError] = useState<string | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editText, setEditText] = useState('')
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [rowError, setRowError] = useState<{ id: string; message: string } | null>(null)
  const [editingProfile, setEditingProfile] = useState(false)
  const [profileDraft, setProfileDraft] = useState('')
  const [savingProfile, setSavingProfile] = useState(false)
  const [profileError, setProfileError] = useState<string | null>(null)
  const [distilling, setDistilling] = useState(false)
  const [clearOpen, setClearOpen] = useState(false)
  const [clearing, setClearing] = useState<MemoryClearScope | null>(null)
  const [clearError, setClearError] = useState<string | null>(null)
  const addingRef = useRef(false)
  const savingRef = useRef(false)
  const deletingRef = useRef(false)
  const togglingRef = useRef(false)
  const savingProfileRef = useRef(false)
  const distillingRef = useRef(false)
  const clearingRef = useRef(false)
  // Esc 取消编辑后输入框卸载时，别让残留的失焦再保存一次
  const skipBlur = useRef(false)

  const entries = memory?.entries ?? []
  // 还没读回来时按开启处理，读到 false 再置灰
  const enabled = memory?.enabled !== false
  const profile = memory?.profile ?? ''
  const updatedAt = memory?.updatedAt ? formatDate(memory.updatedAt) : null

  const failureMessage = (error: unknown) =>
    error instanceof ApiError ? error.message : t('operationFailed')

  // 打开这一栏时读取最新状态
  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setLoadError(null)
    loadMemory(controller.signal)
      .then(setMemory)
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setLoadError(error instanceof ApiError ? error.message : t('operationFailed'))
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoading(false)
        }
      })
    return () => controller.abort()
  }, [t])

  // 开关或清除打断进行中的就地编辑，别让旧输入写回
  const resetEditing = () => {
    skipBlur.current = true
    setEditingId(null)
    setEditText('')
    setRowError(null)
    setEditingProfile(false)
    setProfileDraft('')
    setProfileError(null)
  }

  const toggleEnabled = async (next: boolean) => {
    if (togglingRef.current || loading) {
      return
    }
    togglingRef.current = true
    setToggling(true)
    setToggleError(null)
    try {
      setMemory(await setMemoryEnabled(next))
      resetEditing()
    } catch (error) {
      setToggleError(failureMessage(error))
    } finally {
      togglingRef.current = false
      setToggling(false)
    }
  }

  const add = async () => {
    // 列表还没读回来时先不写，免得 GET 的结果覆盖刚添加的那条
    if (addingRef.current || loading || !enabled) {
      return
    }
    addingRef.current = true
    setAdding(true)
    setAddError(null)
    try {
      setMemory(await addMemory(draft))
      setLoadError(null)
      setDraft('')
    } catch (error) {
      setAddError(failureMessage(error))
    } finally {
      addingRef.current = false
      setAdding(false)
    }
  }

  const startEdit = (entry: MemoryEntry) => {
    skipBlur.current = false
    setEditingId(entry.id)
    setEditText(entry.text)
    setRowError(null)
  }

  const cancelEdit = () => {
    skipBlur.current = true
    setEditingId(null)
    setEditText('')
    setRowError(null)
  }

  const saveEdit = async (entry: MemoryEntry) => {
    if (skipBlur.current) {
      skipBlur.current = false
      return
    }
    if (savingRef.current) {
      return
    }
    if (editText.trim() === entry.text) {
      setEditingId(null)
      setEditText('')
      setRowError(null)
      return
    }
    savingRef.current = true
    setRowError(null)
    try {
      setMemory(await updateMemory(entry.id, editText))
      setLoadError(null)
      setEditingId(null)
      setEditText('')
    } catch (error) {
      setRowError({ id: entry.id, message: failureMessage(error) })
    } finally {
      savingRef.current = false
    }
  }

  const remove = async (entry: MemoryEntry) => {
    if (deletingRef.current || !enabled) {
      return
    }
    deletingRef.current = true
    setDeletingId(entry.id)
    setRowError(null)
    try {
      await deleteMemory(entry.id)
      setMemory((current) =>
        current
          ? { ...current, entries: current.entries.filter((item) => item.id !== entry.id) }
          : current
      )
      setLoadError(null)
    } catch (error) {
      setRowError({ id: entry.id, message: failureMessage(error) })
    } finally {
      deletingRef.current = false
      setDeletingId(null)
    }
  }

  const startProfileEdit = () => {
    setProfileDraft(profile)
    setProfileError(null)
    setEditingProfile(true)
  }

  const cancelProfileEdit = () => {
    setEditingProfile(false)
    setProfileDraft('')
    setProfileError(null)
  }

  const saveProfile = async () => {
    if (savingProfileRef.current) {
      return
    }
    savingProfileRef.current = true
    setSavingProfile(true)
    setProfileError(null)
    try {
      setMemory(await saveMemoryProfile(profileDraft))
      setEditingProfile(false)
      setProfileDraft('')
      showToast({ key: 'settingsMemoryProfileSaved' })
    } catch (error) {
      setProfileError(failureMessage(error))
    } finally {
      savingProfileRef.current = false
      setSavingProfile(false)
    }
  }

  const distill = async () => {
    if (distillingRef.current || !enabled) {
      return
    }
    distillingRef.current = true
    setDistilling(true)
    setProfileError(null)
    try {
      const response = await distillMemory()
      if (response === null) {
        showToast({ key: 'settingsMemoryDistillEmpty' })
      } else {
        setMemory(response)
        showToast({ key: 'settingsMemoryDistillDone' })
      }
    } catch (error) {
      setProfileError(failureMessage(error))
    } finally {
      distillingRef.current = false
      setDistilling(false)
    }
  }

  const clear = async (scope: MemoryClearScope) => {
    if (clearingRef.current) {
      return
    }
    clearingRef.current = true
    setClearing(scope)
    setClearError(null)
    try {
      setMemory(await clearMemory(scope))
      resetEditing()
      setClearOpen(false)
      showToast({ key: 'settingsMemoryCleared' })
    } catch (error) {
      setClearError(failureMessage(error))
    } finally {
      clearingRef.current = false
      setClearing(null)
    }
  }

  const disabledHint = !enabled ? (
    <div className={styles.memoryDisabledHint}>{t('settingsMemoryDisabledHint')}</div>
  ) : null

  return (
    <>
      <SettingCell
        label={t('settingsMemoryEnabled')}
        description={t('settingsMemoryEnabledDescription')}
        status={
          toggleError
            ? { key: 'settingsMemoryError', params: { message: toggleError }, error: true }
            : null
        }
        action={
          <Switch
            checked={enabled}
            disabled={loading || toggling || memory === null}
            label={t('settingsMemoryEnabled')}
            onChange={(next) => void toggleEnabled(next)}
          />
        }
      />
      <SettingCell
        label={t('settingsMemoryClear')}
        description={t('settingsMemoryClearDescription')}
        status={null}
        action={
          <Button
            variant="dangerOutlined"
            size="m"
            className={styles.cellButton}
            disabled={loading || memory === null}
            onClick={() => {
              setClearError(null)
              setClearOpen(true)
            }}
          >
            {t('settingsMemoryClear')}
          </Button>
        }
      />

      <div className={clsx(styles.memorySection, !enabled && styles.memorySectionDisabled)}>
        <div className={styles.memorySectionTitle}>{t('settingsMemoryManualTitle')}</div>
        {disabledHint}
        <div className={clsx(styles.cell, styles.memoryAdd)}>
          <div className={styles.description}>{t('settingsMemoryDescription')}</div>
          <div className={styles.memoryAddRow}>
            <input
              className={styles.memoryInput}
              type="text"
              aria-label={t('settingsMemoryPlaceholder')}
              placeholder={t('settingsMemoryPlaceholder')}
              value={draft}
              disabled={!enabled || loading}
              onChange={(event) => {
                setDraft(event.target.value)
                setAddError(null)
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  void add()
                }
              }}
            />
            <Button
              variant="outlined"
              size="m"
              className={styles.cellButton}
              disabled={adding || loading || !enabled}
              onClick={() => void add()}
            >
              {t('settingsMemoryAdd')}
            </Button>
          </div>
          {addError || loadError ? (
            <div className={clsx(styles.description, styles.error)} role="alert">
              {t('settingsMemoryError', { message: addError ?? loadError ?? '' })}
            </div>
          ) : null}
        </div>
        {entries.map((entry) =>
          editingId === entry.id ? (
            <div key={entry.id} className={clsx(styles.cell, styles.memoryEdit)}>
              <div className={styles.memoryAddRow}>
                <input
                  className={styles.memoryInput}
                  type="text"
                  autoFocus
                  aria-label={t('settingsMemoryEdit')}
                  value={editText}
                  onFocus={(event) => event.target.select()}
                  onChange={(event) => setEditText(event.target.value)}
                  onBlur={() => void saveEdit(entry)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                      event.preventDefault()
                      void saveEdit(entry)
                    } else if (event.key === 'Escape') {
                      event.preventDefault()
                      event.stopPropagation()
                      cancelEdit()
                    }
                  }}
                />
              </div>
              {rowError?.id === entry.id ? (
                <div className={clsx(styles.description, styles.error)} role="alert">
                  {t('settingsMemoryError', { message: rowError.message })}
                </div>
              ) : null}
            </div>
          ) : (
            <SettingCell
              key={entry.id}
              className={styles.memoryEntry}
              label={entry.text}
              status={
                rowError?.id === entry.id
                  ? {
                      key: 'settingsMemoryError',
                      params: { message: rowError.message },
                      error: true,
                    }
                  : null
              }
              action={
                <div className={styles.memoryActions}>
                  <IconButton
                    icon={<IconEditOutline16 />}
                    tooltip={t('settingsMemoryEdit')}
                    disabled={!enabled}
                    onClick={() => startEdit(entry)}
                  />
                  <IconButton
                    icon={<IconTrashOutline16 />}
                    tooltip={t('delete')}
                    disabled={!enabled || deletingId === entry.id}
                    onClick={() => void remove(entry)}
                  />
                </div>
              }
            />
          )
        )}
        {!loading && !loadError && entries.length === 0 ? (
          <div className={clsx(styles.cell, styles.memoryEmpty)}>{t('settingsMemoryEmpty')}</div>
        ) : null}
      </div>

      <div className={clsx(styles.memorySection, !enabled && styles.memorySectionDisabled)}>
        <div className={styles.memorySectionTitle}>
          <span>{t('settingsMemoryProfileTitle')}</span>
          {updatedAt ? (
            <span className={styles.memoryUpdatedAt}>
              {t('settingsMemoryUpdatedAt', { date: updatedAt })}
            </span>
          ) : null}
        </div>
        {disabledHint}
        {editingProfile ? (
          <div className={clsx(styles.cell, styles.memoryEdit)}>
            <textarea
              className={styles.memoryTextarea}
              autoFocus
              rows={7}
              aria-label={t('settingsMemoryProfileEdit')}
              placeholder={t('settingsMemoryProfilePlaceholder')}
              value={profileDraft}
              disabled={savingProfile}
              onChange={(event) => {
                setProfileDraft(event.target.value)
                setProfileError(null)
              }}
            />
            {profileError ? (
              <div className={clsx(styles.description, styles.error)} role="alert">
                {t('settingsMemoryError', { message: profileError })}
              </div>
            ) : null}
            <div className={styles.memoryEditActions}>
              <Button
                variant="outlined"
                size="m"
                className={styles.cellButton}
                disabled={savingProfile}
                onClick={cancelProfileEdit}
              >
                {t('cancel')}
              </Button>
              <Button
                variant="primary"
                size="m"
                className={styles.cellButton}
                disabled={savingProfile}
                onClick={() => void saveProfile()}
              >
                {t(savingProfile ? 'saving' : 'save')}
              </Button>
            </div>
          </div>
        ) : (
          <div className={clsx(styles.cell, styles.memoryProfile)}>
            {loading ? null : profile ? (
              <ProfileText text={profile} />
            ) : (
              <div className={styles.memoryEmpty}>{t('settingsMemoryProfileEmpty')}</div>
            )}
            <div className={styles.memoryProfileActions}>
              {profile ? (
                <Button
                  variant="outlined"
                  size="m"
                  className={styles.cellButton}
                  disabled={!enabled || loading}
                  onClick={startProfileEdit}
                >
                  {t('settingsMemoryProfileEditAction')}
                </Button>
              ) : null}
              <Button
                variant="outlined"
                size="m"
                className={styles.cellButton}
                aria-busy={distilling}
                disabled={!enabled || loading || distilling}
                onClick={() => void distill()}
              >
                {distilling ? <IconLoadingOutline16 /> : null}
                {t(distilling ? 'settingsMemoryDistilling' : 'settingsMemoryDistill')}
              </Button>
            </div>
            {profileError ? (
              <div className={clsx(styles.description, styles.error)} role="alert">
                {t('settingsMemoryError', { message: profileError })}
              </div>
            ) : null}
          </div>
        )}
      </div>

      {clearOpen ? (
        <ClearMemoryConfirm
          busy={clearing}
          error={clearError}
          onCancel={() => {
            if (!clearing) {
              setClearOpen(false)
            }
          }}
          onClear={(scope) => void clear(scope)}
        />
      ) : null}
    </>
  )
}

/** 清除记忆的二次确认：分别对应只清自动记忆和连手动设定一起清。 */
const ClearMemoryConfirm = ({
  busy,
  error,
  onCancel,
  onClear,
}: {
  busy: MemoryClearScope | null
  error: string | null
  onCancel: () => void
  onClear: (scope: MemoryClearScope) => void
}) => {
  const t = useTranslate()
  return (
    <Modal
      title={t('settingsMemoryClearConfirmTitle')}
      className={styles.deleteConfirm}
      onClose={onCancel}
      footer={
        <div className={styles.deleteActions} aria-busy={busy !== null}>
          <Button variant="outlined" autoFocus disabled={busy !== null} onClick={onCancel}>
            {t('cancel')}
          </Button>
          <Button variant="dangerOutlined" disabled={busy !== null} onClick={() => onClear('auto')}>
            {t(busy === 'auto' ? 'settingsMemoryClearing' : 'settingsMemoryClearAuto')}
          </Button>
          <Button variant="danger" disabled={busy !== null} onClick={() => onClear('all')}>
            {t(busy === 'all' ? 'settingsMemoryClearing' : 'settingsMemoryClearAll')}
          </Button>
        </div>
      }
    >
      <div className={styles.clearOptions}>
        <div>{t('settingsMemoryClearAutoDescription')}</div>
        <div>{t('settingsMemoryClearAllDescription')}</div>
        {error ? (
          <div className={styles.error} role="alert">
            {t('settingsMemoryError', { message: error })}
          </div>
        ) : null}
      </div>
    </Modal>
  )
}

/** 删除确认保留在设置之上；失败可重试，成功只关闭确认弹窗。 */
const DeleteAllConfirm = ({
  historyDelete,
}: {
  historyDelete: ReturnType<typeof useHistoryDelete>
}) => {
  const t = useTranslate()
  return (
    <Modal
      title={t('deleteAllSessionsModalTitle')}
      className={styles.deleteConfirm}
      onClose={historyDelete.cancel}
      footer={
        <div className={styles.deleteActions} aria-busy={historyDelete.busy}>
          <Button
            variant="outlined"
            autoFocus
            disabled={historyDelete.busy}
            onClick={historyDelete.cancel}
          >
            {t('cancel')}
          </Button>
          <Button
            variant="danger"
            disabled={historyDelete.busy}
            onClick={() => void historyDelete.confirm()}
          >
            {t(historyDelete.busy ? 'historyDeleting' : 'deleteAllSessions')}
          </Button>
        </div>
      }
    >
      {t('deleteAllSessionsModalDescription')}
    </Modal>
  )
}

const useHistoryDelete = () => {
  const [opened, setOpened] = useState(false)
  const [busy, setBusy] = useState(false)
  const deleting = useRef(false)

  const confirm = async () => {
    if (deleting.current) {
      return
    }
    deleting.current = true
    setBusy(true)
    try {
      await clearHistory()
      setOpened(false)
      showToast({ key: 'historyDeleted' })
    } catch {
      showToast({ key: 'historyDeleteFailed', type: 'error' })
    } finally {
      deleting.current = false
      setBusy(false)
    }
  }

  return {
    opened,
    busy,
    open: () => setOpened(true),
    cancel: () => {
      if (!deleting.current) {
        setOpened(false)
      }
    },
    confirm,
  }
}

const LocationSetting = () => {
  const t = useTranslate()
  const locale = useSettings((state) => state.locale)
  const location = useSettings((state) => state.location)
  const province =
    location?.region === 'CN'
      ? provinces.find((item) => item.code === location.province)
      : undefined

  return (
    <SettingCell
      label={t('settingsLocation')}
      status={null}
      className={styles.locationCell}
      action={
        <div className={styles.locationSelectors}>
          {isChineseBrowser() ? (
            <>
              <Select
                ariaLabel={t('settingsLocationProvince')}
                className={styles.provinceSelect}
                value={province?.code ?? ''}
                placeholder={t('settingsLocationProvince')}
                options={provinces.map((item) => ({ value: item.code, label: item.name }))}
                onChange={(value) => {
                  if (value !== province?.code) {
                    setLocation({ region: 'CN', province: value })
                  }
                }}
              />
              <Select
                ariaLabel={t('settingsLocationCity')}
                className={styles.citySelect}
                value={province ? (location?.city ?? '') : ''}
                disabled={!province?.cities.length}
                placeholder={t('settingsLocationCity')}
                options={
                  province?.cities.map((item) => ({ value: item.code, label: item.name })) ?? []
                }
                onChange={(value) => {
                  if (province) {
                    setLocation({ region: 'CN', province: province.code, city: value })
                  }
                }}
              />
            </>
          ) : (
            <Select
              ariaLabel={t('settingsLocationRegion')}
              className={styles.regionSelect}
              value={location?.region ?? ''}
              placeholder={t('settingsLocationRegion')}
              options={regionCodes
                .map((code) => ({ value: code, label: getRegionName(code, locale) }))
                .sort((a, b) => a.label.localeCompare(b.label, locale))}
              onChange={(value) => setLocation({ region: value })}
            />
          )}
        </div>
      }
    />
  )
}

/** 需要登录时才有退出登录；退出成功后 App 会切回登录页。 */
const LogoutSetting = () => {
  const t = useTranslate()
  const authRequired = useAuth((state) => state.authRequired)
  const [busy, setBusy] = useState(false)
  if (!authRequired) {
    return null
  }
  const onLogout = async () => {
    if (busy) {
      return
    }
    setBusy(true)
    try {
      await logout()
      closeSettings()
    } catch {
      showToast({ key: 'logoutFailed', type: 'error' })
    } finally {
      setBusy(false)
    }
  }
  return (
    <SettingCell
      label={t('logout')}
      status={null}
      action={
        <Button
          variant="outlined"
          size="m"
          className={styles.cellButton}
          disabled={busy}
          onClick={() => void onLogout()}
        >
          {busy ? t('loggingOut') : t('logout')}
        </Button>
      }
    />
  )
}

const LocaleSetting = () => {
  const t = useTranslate()
  const locale = useSettings((state) => state.locale)
  return (
    <SettingCell
      label={t('settingsLocalePreference')}
      status={null}
      action={
        <Select
          ariaLabel={t('settingsLocalePreference')}
          value={locale}
          options={[
            { value: 'zh-CN', label: t('settingsLocaleZhCN'), lang: 'zh-CN' },
            { value: 'en-US', label: t('settingsLocaleEnUS'), lang: 'en' },
          ]}
          onChange={setLocale}
        />
      }
    />
  )
}

/** 朗读音色：stella（海星，女声）/ tide（暗潮，男声） */
const TtsVoiceSetting = () => {
  const t = useTranslate()
  const ttsVoice = useSettings((state) => state.ttsVoice)
  return (
    <SettingCell
      label={t('settingsTtsVoice')}
      status={null}
      action={
        <Select
          ariaLabel={t('settingsTtsVoice')}
          value={ttsVoice}
          options={[
            { value: 'stella', label: t('settingsTtsVoiceStella') },
            { value: 'tide', label: t('settingsTtsVoiceTide') },
          ]}
          onChange={setTtsVoice}
        />
      }
    />
  )
}

/** 覆盖导入的二次确认，叠在设置弹窗上 */
const ImportConfirm = ({
  historyImport,
}: {
  historyImport: ReturnType<typeof useHistoryImport>
}) => {
  const t = useTranslate()
  return (
    <Modal
      title={t('historyImportConfirmTitle')}
      className={styles.importConfirm}
      onClose={historyImport.cancel}
      footer={
        <>
          <Button variant="outlined" size="m" autoFocus onClick={historyImport.cancel}>
            {t('cancel')}
          </Button>
          <Button variant="dangerOutlined" size="m" onClick={() => void historyImport.confirm()}>
            {t('historyImportConfirm')}
          </Button>
        </>
      }
    >
      <div className={styles.importConfirmText}>{t('historyImportConfirmDescription')}</div>
    </Modal>
  )
}

const themeOptions: { value: ThemePreference; label: TranslationKey; icon: ReactNode }[] = [
  {
    value: 'light',
    label: 'avatarMenuSettingsDialogThemeSelectLightOption',
    icon: <IconLightOutline16 />,
  },
  {
    value: 'dark',
    label: 'avatarMenuSettingsDialogThemeSelectDarkOption',
    icon: <IconDarkOutline16 />,
  },
  {
    value: 'system',
    label: 'avatarMenuSettingsDialogThemeSelectSystemOption',
    icon: <IconFollowsystemOutline16 />,
  },
]

/**
 * 主题项：标题下方浅色 / 深色 / 跟随系统三个选块。
 * 与下方语言选项连续排列。
 */
const ThemeSetting = () => {
  const t = useTranslate()
  const themePreference = useSettings((state) => state.themePreference)
  const label = t('avatarMenuSettingsDialogThemeItemLabel')
  return (
    <div className={styles.theme}>
      {label}
      <div role="radiogroup" aria-label={label} className={styles.themeOptions}>
        {themeOptions.map((option) => (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={themePreference === option.value}
            className={clsx(
              styles.themeOption,
              themePreference === option.value && styles.themeOptionSelected
            )}
            onClick={() => setThemePreference(option.value)}
          >
            {option.icon}
            {t(option.label)}
          </button>
        ))}
      </div>
    </div>
  )
}

/** `reason` 为失败原因的文案 key，展示时按当前语言翻译后填入 `message` 参数。 */
type Status = (TranslationMessage & { error?: boolean; reason?: TranslationKey }) | null

/** 导出失败附带原因：预期的错误用对应文案作原因，其他错误用错误信息。 */
const errorStatus = (key: TranslationKey, error: unknown): Status => ({
  key,
  ...(error instanceof BackupError
    ? { reason: error.key }
    : { params: { message: error instanceof Error ? error.message : String(error) } }),
  error: true,
})

const SettingCell = ({
  label,
  description,
  status,
  action,
  className,
}: {
  label: string
  description?: string
  status: Status
  action: ReactNode
  className?: string
}) => {
  const t = useTranslate()
  return (
    <div className={clsx(styles.cell, styles.row, className)}>
      <div className={styles.text}>
        <div className={styles.label}>{label}</div>
        {status || description ? (
          <div className={clsx(styles.description, status?.error && styles.error)}>
            {status
              ? t(status.key, status.reason ? { message: t(status.reason) } : status.params)
              : description}
          </div>
        ) : null}
      </div>
      {action}
    </div>
  )
}

/** 选文件后先提示覆盖；确认后才检查文件并执行导入，任何错误都提示导入失败。 */
const useHistoryImport = () => {
  const [file, setFile] = useState<File | null>(null)
  const [progress, setProgress] = useState<{ processed: number; total?: number } | null>(null)
  const [status, setStatus] = useState<Status>(null)
  const importing = useRef(false)

  const confirm = async () => {
    if (!file || importing.current) {
      return
    }
    importing.current = true
    setFile(null)
    setProgress({ processed: 0 })
    setStatus(null)
    try {
      const count = await importHistory(file, (processed, total) =>
        setProgress({ processed, total })
      )
      setStatus({ key: count === 1 ? 'historyImportedOne' : 'historyImported', params: { count } })
    } catch {
      setStatus({ key: 'historyImportFailed', error: true })
    } finally {
      importing.current = false
      setProgress(null)
    }
  }

  return {
    file,
    busy: progress !== null,
    progress,
    status,
    select: setFile,
    cancel: () => setFile(null),
    dismiss: () => {
      setFile(null)
      setStatus(null)
    },
    confirm,
  }
}

/** 导入 = 覆盖：用选中文件替换本地全部会话与附件。 */
const ImportHistory = ({
  historyImport,
  disabled,
}: {
  historyImport: ReturnType<typeof useHistoryImport>
  disabled: boolean
}) => {
  const t = useTranslate()
  const inputRef = useRef<HTMLInputElement>(null)
  const { progress } = historyImport

  return (
    <SettingCell
      className={progress ? styles.importing : undefined}
      label={t('historyImport')}
      description={t('historyImportDescription')}
      status={historyImport.status}
      action={
        <>
          <Button
            variant="outlined"
            size="m"
            className={clsx(styles.cellButton, styles.uploadButton)}
            aria-busy={historyImport.busy}
            aria-label={historyImport.busy ? t('historyImport') : undefined}
            disabled={disabled}
            onClick={() => inputRef.current?.click()}
          >
            {progress ? (
              <IconLoadingOutline16 />
            ) : (
              <>
                <IconUploadOutline14 />
                {t('upload')}
              </>
            )}
          </Button>
          <input
            ref={inputRef}
            type="file"
            accept=".zip,application/zip,application/x-zip-compressed"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (file) {
                historyImport.select(file)
              }
            }}
          />
          {progress?.total !== undefined && (
            <div className={styles.importProgress}>
              <div
                className={styles.importTrack}
                role="progressbar"
                aria-label={t('historyImport')}
                aria-valuemin={0}
                aria-valuemax={progress.total}
                aria-valuenow={progress.processed}
              >
                <span
                  style={{
                    width: `${progress.total ? (progress.processed / progress.total) * 100 : 0}%`,
                  }}
                />
              </div>
              <span>
                {progress.processed} / {progress.total}
              </span>
            </div>
          )}
        </>
      }
    />
  )
}

/** 将全部会话及图片导出为 ZIP 文件并下载 */
const ExportHistory = ({ disabled }: { disabled: boolean }) => {
  const t = useTranslate()
  const empty = useChatStore((state) => state.sessions.length === 0)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<Status>(null)

  const onExport = async () => {
    setBusy(true)
    setStatus(null)
    try {
      const { name, blob } = await exportHistory()
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = name
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 10_000)
    } catch (error) {
      setStatus(errorStatus('historyExportFailed', error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <SettingCell
      label={t('exportAllLabel')}
      description={t('historyExportDescription')}
      status={status}
      action={
        <Button
          variant="outlined"
          size="m"
          className={styles.cellButton}
          disabled={disabled || busy || empty}
          onClick={() => void onExport()}
        >
          <IconDownloadOutline16 />
          {t('exportAllDownload')}
        </Button>
      }
    />
  )
}
