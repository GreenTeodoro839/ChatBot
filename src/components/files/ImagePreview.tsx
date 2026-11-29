import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { create } from 'zustand'
import { useTranslate } from '../../i18n/index.js'
import { IconCloseOutline16 } from '../base/icons.js'
import styles from './ImagePreview.module.css'

type Preview = {
  url: string
  alt: string
  /** 打开预览的元素；关闭后焦点回到这里 */
  trigger: HTMLElement | null
}

const usePreviewStore = create<{ preview: Preview | null }>(() => ({ preview: null }))

/** 在页内预览一张图片。trigger 是打开它的元素，关闭后焦点回到这里。 */
export const openImagePreview = (url: string, alt: string, trigger?: HTMLElement | null) => {
  usePreviewStore.setState({ preview: { url, alt, trigger: trigger ?? null } })
}

export const closeImagePreview = () => usePreviewStore.setState({ preview: null })

/** 挂在应用根部的宿主：同一时间只有一个预览 */
export const ImagePreviewHost = () => {
  const preview = usePreviewStore((state) => state.preview)
  return preview ? <ImagePreview key={preview.url} preview={preview} /> : null
}

/** 遮罩 + 居中的原图，Esc / 点遮罩 / 关闭按钮关闭 */
const ImagePreview = ({ preview }: { preview: Preview }) => {
  const t = useTranslate()
  const closeRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    closeRef.current?.focus()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') {
        return
      }
      // 只关掉预览，不再触发底下弹窗的 Esc
      event.stopPropagation()
      closeImagePreview()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      ;(preview.trigger ?? previous)?.focus()
    }
  }, [preview])

  return createPortal(
    <div
      className={styles.overlay}
      role="dialog"
      aria-modal="true"
      aria-label={preview.alt || t('imagePreview')}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          closeImagePreview()
        }
      }}
    >
      <img className={styles.image} src={preview.url} alt={preview.alt} />
      <button
        ref={closeRef}
        type="button"
        className={styles.close}
        aria-label={t('close')}
        onClick={closeImagePreview}
      >
        <IconCloseOutline16 />
      </button>
    </div>,
    document.body
  )
}
