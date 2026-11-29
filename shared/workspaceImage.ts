/**
 * 把 Markdown 图片地址解析成工作区里的文件路径（相对工作区根目录）。
 * 只认 `/workspace/<路径>` 和相对工作区根目录的路径；URL、data:、别的绝对路径都不算。
 * 不是工作区文件时返回 null，前端保持原来的显示方式。
 */
export const workspaceImagePath = (destination: string): string | null => {
  let value = destination.trim()
  // CommonMark 的 <...> 包裹；mdast 解析后一般已经去掉，这里再兜一次
  if (value.length >= 2 && value.startsWith('<') && value.endsWith('>')) {
    value = value.slice(1, -1)
  }
  // 查询串和片段不属于文件名，和 dsh 的做法一致
  const suffix = value.search(/[?#]/)
  if (suffix !== -1) {
    value = value.slice(0, suffix)
  }
  if (value === '') {
    return null
  }
  let decoded: string
  try {
    decoded = decodeURIComponent(value)
  } catch {
    return null
  }
  if (decoded === '' || /\p{Cc}/u.test(decoded)) {
    return null
  }
  // 协议（含 data:）和网络路径不是工作区文件
  if (
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(decoded) ||
    decoded.startsWith('//') ||
    decoded.startsWith('\\\\')
  ) {
    return null
  }
  let path: string
  if (decoded.startsWith('/')) {
    if (!decoded.startsWith('/workspace/')) {
      return null
    }
    path = decoded.slice('/workspace/'.length)
  } else {
    path = decoded
  }
  // 收拢 . 和 ..，越过工作区根目录就不认
  const segments: string[] = []
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.') {
      continue
    }
    if (segment === '..') {
      if (segments.length === 0) {
        return null
      }
      segments.pop()
      continue
    }
    segments.push(segment)
  }
  return segments.length > 0 ? segments.join('/') : null
}
