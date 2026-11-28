/** 会话标题：提问的第一行，去掉首尾空白，最多 30 个字；为空时返回 null。 */
export const generateTitle = (question: string): string | null => {
  const firstLine = (question.split(/\r\n|\r|\n/)[0] ?? '').trim()
  if (firstLine === '') {
    return null
  }
  const characters = [...firstLine]
  return characters.length > 30 ? characters.slice(0, 30).join('') : firstLine
}
