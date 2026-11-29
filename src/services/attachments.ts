import { create } from 'zustand'
import type { TranslationMessage } from '../i18n/index.js'
import { throwIfAborted } from '../utils/abort.js'
import { resizeUploadImage } from '../utils/resizeUploadImage.js'
import { request } from './api/client.js'
import { classifyApiError, isRetryableApiError } from './api/errors.js'
import { ACCEPT_FILE_EXTS } from './uploadExts.js'

/** 允许上传的扩展名，按扩展名白名单过滤，清单见 uploadExts.ts */
export const ACCEPTED_EXTS = ACCEPT_FILE_EXTS
/** 选择文件对话框的过滤条件 */
export const ACCEPT = ACCEPTED_EXTS.map((ext) => `.${ext}`).join(',')
/** 单文件大小上限，与后端 PUT /api/files/:id 的上限一致 */
export const MAX_SIZE_MB = 64
/** 纯文本、代码、表格、电子书原文件上限更小 */
export const MAX_USER_DATA_SIZE_MB = 32
export const MAX_COUNT = 50
/** 同时上传的文件数 */
const MAX_CONCURRENT = 3

/** 文件扩展名（小写，不含点）；没有扩展名时为空 */
export const getFileExt = (name: string) => {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

export const isAcceptedExt = (name: string) => ACCEPTED_EXTS.includes(getFileExt(name))

/** 需要按整份文档处理的格式；其余非图片文件（纯文本、代码、表格、电子书）上限更小 */
const DOCUMENT_EXTS = new Set(['pdf', 'doc', 'docx', 'ppt', 'pptx'])

/** 文件允许的最大体积（MB），文档和图片用较大的上限 */
const getMaxSizeMB = (file: File) =>
  !isImage(resolveMimeType(file)) && !DOCUMENT_EXTS.has(getFileExt(file.name))
    ? MAX_USER_DATA_SIZE_MB
    : MAX_SIZE_MB

/** 添加前校验：格式 → 大小 → 数量，任一不满足即整批不添加 */
export const validateFiles = (files: File[], currentCount: number): TranslationMessage | null => {
  if (files.some((file) => !isAcceptedExt(file.name))) {
    return { key: 'uploadUnsupportedFormat' }
  }
  const oversized = files.find((file) => file.size > getMaxSizeMB(file) * 1024 * 1024)
  if (oversized) {
    return { key: 'uploadMaxMBSize', params: { size: getMaxSizeMB(oversized) } }
  }
  if (currentCount + files.length > MAX_COUNT) {
    return { key: 'uploadMaxFiles', params: { count: MAX_COUNT } }
  }
  return null
}

/**
 * 上传失败在附件上显示的文案：能具体说明原因的用具体原因，其余统一「上传失败」。
 * 服务端原文多为英文且较长，不直接展示。
 */
export const describeUploadError = (error: unknown): TranslationMessage => {
  if (classifyApiError(error) === 'serverBusy') {
    return { key: 'uploadServerBusy' }
  }
  return { key: 'uploadFileStatusFailed' }
}

type UploadTaskState = { tasks: Record<string, UploadTask> }

/**
 * 上传任务按附件的本地 id 登记，供界面显示进度。
 * 上传用本地 id 作为后端文件 id，完成后不再需要额外的服务端标识。
 */
export type UploadTask =
  | { status: 'uploading' }
  | { status: 'done' }
  | { status: 'error'; error: TranslationMessage; retryable: boolean }

export const useUploads = create<UploadTaskState>(() => ({ tasks: {} }))

const setTask = (id: string, task: UploadTask | null) =>
  useUploads.setState((state) => ({
    tasks: task
      ? { ...state.tasks, [id]: task }
      : Object.fromEntries(Object.entries(state.tasks).filter(([key]) => key !== id)),
  }))

type Job = () => Promise<void>
const queue: Job[] = []
let running = 0

const next = () => {
  while (running < MAX_CONCURRENT) {
    const job = queue.shift()
    if (!job) {
      return
    }
    running++
    void job().finally(() => {
      running--
      next()
    })
  }
}

/** 排队上传，最多同时上传 MAX_CONCURRENT 个；排队期间中止的任务不会发出请求 */
const enqueue = (job: Job) =>
  new Promise<void>((resolve, reject) => {
    queue.push(async () => {
      try {
        await job()
        resolve()
      } catch (error) {
        reject(error)
      }
    })
    next()
  })

/** PUT /api/files/:id：请求体是原始字节，文件名和类型放在请求头里，成功返回 204 */
const putFile = async (id: string, file: File, signal: AbortSignal) => {
  await request(`/api/files/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: {
      'Content-Type': file.type || 'application/octet-stream',
      'X-File-Name': encodeURIComponent(file.name),
    },
    body: file,
    signal,
  })
}

const pending = new Map<string, { promise: Promise<void>; controller: AbortController }>()

/** 开始（或复用进行中的）上传；图片先按长边上限缩小，失败时任务记为 error 并抛出原错误 */
export const uploadAttachment = (id: string, file: File, isImage: boolean): Promise<void> => {
  const current = pending.get(id)
  if (current) {
    return current.promise
  }
  const controller = new AbortController()
  setTask(id, { status: 'uploading' })
  const promise = enqueue(async () => {
    throwIfAborted(controller.signal)
    const upload = isImage ? await resizeUploadImage(file, controller.signal) : file
    throwIfAborted(controller.signal)
    await putFile(id, upload, controller.signal)
  })
    .then(() => {
      setTask(id, { status: 'done' })
    })
    .catch((error: unknown) => {
      if (controller.signal.aborted) {
        setTask(id, null)
      } else {
        setTask(id, {
          status: 'error',
          error: describeUploadError(error),
          retryable: isRetryableApiError(error),
        })
      }
      throw error
    })
    .finally(() => pending.delete(id))
  pending.set(id, { promise, controller })
  return promise
}

export const cancelUpload = (id: string) => {
  pending.get(id)?.controller.abort()
  setTask(id, null)
}

/** 各扩展名对应的 MIME：部分系统（如 Windows）给不出 file.type，按扩展名补齐 */
const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
}

const VIEW_MIME_BY_EXT: Record<string, string> = {
  ...MIME_BY_EXT,
  apng: 'image/png',
  jpe: 'image/jpeg',
  jfif: 'image/jpeg',
  pjp: 'image/jpeg',
  pjpeg: 'image/jpeg',
  bmp: 'image/bmp',
  dib: 'image/bmp',
  ico: 'image/x-icon',
  cur: 'image/x-icon',
  avif: 'image/avif',
  avifs: 'image/avif',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  heic: 'image/heic',
  heif: 'image/heif',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
}

/** 展示附件时只按后缀确定类型。 */
export const getFileViewType = (name: string) => {
  const ext = getFileExt(name)
  return Object.hasOwn(VIEW_MIME_BY_EXT, ext) ? VIEW_MIME_BY_EXT[ext] : ''
}

/** 取文件的 MIME：优先用浏览器给出的类型，缺失时按扩展名推断 */
export const resolveMimeType = (file: File) => file.type || MIME_BY_EXT[getFileExt(file.name)] || ''

export const isImage = (mimeType: string) => mimeType.startsWith('image/')

/** 文件扩展名（大写），用于卡片元信息 */
export const getExtension = (name: string) => {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toUpperCase() : ''
}

export const formatSize = (bytes: number) => {
  if (bytes < 1024) {
    return `${bytes} B`
  }
  const units = ['KB', 'MB', 'GB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`
}
