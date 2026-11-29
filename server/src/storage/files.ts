import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { isRecord } from '../values.ts'

/**
 * 附件内容。目前只有一个默认用户，目录是 <dataDir>/users/default。
 * 每个文件放在 files/<id>/ 下：data 是原始字节，meta.json 存文件名和 MIME。
 */

export const DEFAULT_USER_ID = 'default'

/** 用户数据目录。工作区在它下面的 workspaces/<会话id>/，见 workspaceDir。 */
export const userDir = (dataDir: string): string => path.join(dataDir, 'users', DEFAULT_USER_ID)

/** 附件 id：字母或数字开头，之后是字母、数字、`_` `.` `:` `-`，最长 128。 */
export const FILE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/

export const isFileId = (value: string): boolean => FILE_ID_PATTERN.test(value)

export type FileMeta = {
  name: string
  type: string
}

export type StoredFile = FileMeta & {
  data: Buffer
}

export type FileStore = {
  /** 新建或覆盖；id 不合法时抛错 */
  save: (id: string, data: Uint8Array, name: string, type: string) => Promise<void>
  /** 不存在或内容坏了时返回 null */
  get: (id: string) => Promise<StoredFile | null>
  /** 只读 meta.json，不读文件内容；不存在时返回 null */
  getMeta: (id: string) => Promise<FileMeta | null>
  /** 删掉一个附件；不存在或 id 不合法时什么也不做 */
  remove: (id: string) => Promise<void>
  /** 原始字节的路径，放附件到工作区时用它做硬链接；id 必须是合法的 */
  dataPath: (id: string) => string
}

const DATA_FILE = 'data'
const META_FILE = 'meta.json'

const parseMeta = (text: string): FileMeta | null => {
  try {
    const meta = JSON.parse(text) as unknown
    if (!isRecord(meta) || typeof meta.name !== 'string' || typeof meta.type !== 'string') {
      return null
    }
    return { name: meta.name, type: meta.type }
  } catch {
    return null
  }
}

const truncateUtf8 = (text: string, maxBytes: number): string => {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return text
  }
  let used = 0
  const parts: string[] = []
  for (const character of text) {
    const size = Buffer.byteLength(character, 'utf8')
    if (used + size > maxBytes) {
      break
    }
    used += size
    parts.push(character)
  }
  return parts.join('')
}

/** 截断时保留扩展名，结果不超过 maxBytes 个 UTF-8 字节。 */
const truncateName = (name: string, maxBytes: number): string => {
  if (Buffer.byteLength(name, 'utf8') <= maxBytes) {
    return name
  }
  const dot = name.lastIndexOf('.')
  let extension = dot > 0 ? name.slice(dot) : ''
  if (extension !== '' && Buffer.byteLength(extension, 'utf8') >= maxBytes) {
    extension = ''
  }
  const stem = extension === '' ? name : name.slice(0, dot)
  const room = maxBytes - Buffer.byteLength(extension, 'utf8')
  const trimmed = truncateUtf8(stem, room)
  if (trimmed !== '') {
    return `${trimmed}${extension}`
  }
  return truncateUtf8(`file${extension}`, maxBytes)
}

/** Windows 上不能直接当文件名的设备名，前面加下划线。 */
const WINDOWS_DEVICE_NAMES = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  'com1',
  'com2',
  'com3',
  'com4',
  'com5',
  'com6',
  'com7',
  'com8',
  'com9',
  'lpt1',
  'lpt2',
  'lpt3',
  'lpt4',
  'lpt5',
  'lpt6',
  'lpt7',
  'lpt8',
  'lpt9',
])

/**
 * 放进沙箱 uploads/ 的名字。照 dsh 的显示名清洗：只取文件名部分（两种路径分隔符都认），
 * 去掉控制字符，`< > : " | ? *` 换成下划线，去掉结尾的点和空格，Windows 设备名加下划线，
 * 最多 200 个 UTF-8 字节并保留扩展名。用完还是空名字时叫 file。
 */
export const safeUploadName = (name: string): string => {
  const base = (name.split(/[\\/]/).pop() ?? '')
    .replace(/\p{Cc}/gu, '')
    .replace(/[<>:"|?*]/g, '_')
    .replace(/[. ]+$/, '')
  if (base === '' || base === '.' || base === '..') {
    return 'file'
  }
  const isDevice = WINDOWS_DEVICE_NAMES.has(base.split('.')[0].toLowerCase())
  const safe = isDevice ? `_${base}` : base
  return truncateName(safe, 200)
}

export const createFileStore = (root: string): FileStore => {
  const filesDir = path.join(root, 'files')
  const dirOf = (id: string): string => path.join(filesDir, id)
  const dataPath = (id: string): string => {
    if (!isFileId(id)) {
      throw new Error(`不合法的文件 id：${id}`)
    }
    return path.join(dirOf(id), DATA_FILE)
  }

  return {
    dataPath,
    save: async (id, data, name, type) => {
      const dir = dirOf(id)
      if (!isFileId(id)) {
        throw new Error(`不合法的文件 id：${id}`)
      }
      await mkdir(dir, { recursive: true })
      // 先写唯一名字的临时文件再 rename：同一个 id 重新上传时产生新的 inode，
      // uploads/ 里的硬链接还指向旧内容，沙箱不会看到文件在脚下被改。
      const temporary = path.join(dir, `${DATA_FILE}.tmp-${randomUUID()}`)
      try {
        await writeFile(temporary, data)
        await rename(temporary, path.join(dir, DATA_FILE))
      } catch (error) {
        await rm(temporary, { force: true })
        throw error
      }
      await writeFile(path.join(dir, META_FILE), JSON.stringify({ name, type }))
    },
    get: async (id) => {
      if (!isFileId(id)) {
        return null
      }
      try {
        const [data, metaText] = await Promise.all([
          readFile(path.join(dirOf(id), DATA_FILE)),
          readFile(path.join(dirOf(id), META_FILE), 'utf8'),
        ])
        const meta = parseMeta(metaText)
        return meta === null ? null : { data, ...meta }
      } catch {
        return null
      }
    },
    getMeta: async (id) => {
      if (!isFileId(id)) {
        return null
      }
      try {
        return parseMeta(await readFile(path.join(dirOf(id), META_FILE), 'utf8'))
      } catch {
        return null
      }
    },
    remove: async (id) => {
      if (!isFileId(id)) {
        return
      }
      await rm(dirOf(id), { recursive: true, force: true })
    },
  }
}
