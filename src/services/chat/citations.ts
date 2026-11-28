/** 正文里的完整引用标记，由模型直接写在文本里，渲染时换成角标 */
const CITATION = /\[citation:\d+\]/g

/**
 * 流式输出时末尾可能只收到 [citation:N] 的一部分（如「[citation:」），
 * 先隐藏这段半成品，避免它以普通正文的形式闪现。不匹配单独一个「[」，避免误伤链接开头。
 */
const PARTIAL_CITATION = /\[c(?:i(?:t(?:a(?:t(?:i(?:o(?:n(?::\d*)?)?)?)?)?)?)?)?$/

/** 复制的文字、朗读、请求上下文和导出里不带引用标记 */
export const stripCitations = (text: string) => text.replace(CITATION, '')

/** 思考内容里的引用标记只说明格式，没有角标可对应，展示时一并去掉 */
const CITATION_MENTION = /\[citation:[^\]]*\]/g
export const stripCitationMentions = (text: string) => text.replace(CITATION_MENTION, '')

/** 仅供流式展示：去掉正文末尾还没写完的引用标记 */
export const stripPartialCitation = (text: string) => text.replace(PARTIAL_CITATION, '')
