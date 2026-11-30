/**
 * 前后端共用的协议类型，只有类型，没有运行时代码。
 * 前端导入写 `.js` 后缀（rspack 解析到 `.ts`），后端写 `.ts` 后缀。字段说明见 doc/plan/02-protocol.md。
 */

import type { UserMessage } from './session.js'

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue }

/** 深度思考的档位。`off` 表示请求里不带推理档位。 */
export type ReasoningLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/**
 * 模型的引用，两个都是名字：前端只认名字，不知道供应商 id 和模型 id。
 * 供应商名在全部供应商里唯一，模型名在同一个供应商里唯一，后端启动时检查，
 * 见 doc/plan/23-model-names.md。
 */
export type ModelRef = {
  /** 供应商的 name */
  provider: string
  /** 模型的 name */
  name: string
}

export type StatusResponse = {
  /** 配置了登录口令时为 true */
  authRequired: boolean
  loggedIn: boolean
}

export type LoginRequest = {
  password: string
  /** 登录成功后发放凭据的方式；默认 cookie，bearer 给原生客户端用。 */
  mode?: 'cookie' | 'bearer'
}

/** `POST /api/auth/login` 在 bearer 模式下的响应；未配置口令时两个字段都是 null。 */
export type LoginTokenResponse = {
  token: string | null
  expiresAt: number | null
}

export type ModelInfo = {
  /** 和 ModelRef.name 是同一个名字 */
  name: string
  /** 支持的思考档位，第一项是开关打开时用的档位。空数组表示这个模型不思考。 */
  levels: Exclude<ReasoningLevel, 'off'>[]
  /** 思考能不能关掉。关不掉时界面上开关禁用，请求带 levels[0]。 */
  canDisable: boolean
  /** 供应商的密钥等配置齐全，可以调用 */
  available: boolean
}

export type ModelsResponse = {
  /** 按供应商分组。供应商名在全部供应商里唯一，这里没有供应商 id。 */
  providers: {
    name: string
    models: ModelInfo[]
  }[]
  web: { available: boolean }
  speech: { available: boolean }
}

/** 会话列表里的一项，只有列表用的元数据；消息在打开会话时才读。 */
export type SessionSummary = {
  id: string
  title: string
  createdAt: number
  updatedAt: number
}

/** `GET /api/sessions` 和导入提交的响应。 */
export type SessionsResponse = {
  sessions: SessionSummary[]
}

/** `PATCH /api/sessions/:id`：只改标题，不动版本号。 */
export type RenameSessionRequest = {
  title: string
}

/** `POST /api/imports` 的响应，之后的导入接口都带这个 id。 */
export type CreateImportResponse = {
  id: string
}

/** `PATCH /api/imports/:id/sessions`：给导入的会话回填附件的 MIME。 */
export type UpdateImportTypesRequest = {
  /** 附件 id 到 MIME 的对应；这里没有的附件改成空字符串 */
  types: Record<string, string>
  sessionIds: string[]
}

/** 一轮生成用的设置。前端每次操作都带上。 */
export type TurnSettings = {
  /** 要用的模型：供应商名加模型名 */
  model: ModelRef
  reasoning: ReasoningLevel
  tools: { web: boolean }
  client: { timeZone: string; locale: string; reminder: string }
}

/**
 * `POST /api/chat` 的请求体：用户的一次操作。前端不传历史，后端从存着的会话里取。
 * 提问的消息 id 和占位回复的 id 由前端生成并带上，本地的乐观更新和后端存下的一致。
 */
export type ChatCommand = TurnSettings &
  (
    | { op: 'send'; sessionId: string; question: UserMessage; replyId: string }
    | { op: 'regenerate'; sessionId: string; messageId?: string; replyId: string }
    | {
        op: 'edit'
        sessionId: string
        /** 被编辑的提问 */
        messageId: string
        /** 编辑后的新提问，沿用原来的附件 */
        question: UserMessage
        replyId: string
      }
  )

/** `POST /api/sessions/:id/select`：切换消息版本。 */
export type SelectVersionRequest = {
  messageId: string
}

/** 上下文里的一次提问；由后端从存着的会话里取 */
export type ChatQuestion = {
  text: string
  images: { fileId: string; mimeType: string }[]
  files: { fileId: string; name: string; size: number }[]
}

/**
 * 后端回放用的消息。前端原样保存、原样带回，不解读内容。
 * 一轮正常结束时由 `done` 事件给出；没有走完的轮次为 null。
 */
export type ReplayItem = Record<string, unknown>

export type ChatTurn = {
  user: ChatQuestion
  /** 这条提问后面的回答；还没有回答时为 null */
  assistant: {
    replay: ReplayItem[] | null
    /** 回答的正文；replay 为 null 时后端只用它重建上下文 */
    text: string
  } | null
}

export type ChatErrorKind =
  | 'model_not_found'
  | 'provider_unconfigured'
  | 'provider_auth'
  | 'rate_limited'
  | 'provider_error'
  | 'network'
  | 'context_overflow'
  | 'bad_request'
  | 'sandbox_unavailable'
  | 'search_unavailable'
  | 'internal'

/** 普通接口出错时的响应体。401、409 这类由状态码表达的情况不带 kind。 */
export type ApiErrorBody = {
  error: { kind?: ChatErrorKind; message: string }
}

export type ToolStatus = 'done' | 'error' | 'timeout'

export type SearchSource = {
  url: string
  title: string
  snippet: string
  siteName: string | null
  siteIcon: string | null
  publishedAt: string | null
}

export type FetchedPage = {
  url: string
  title: string
}

export type OutputFile = {
  path: string
  size: number
  mtime: number
}

/** 用户在设置里手动保存的一条记忆。模型不写入记忆，见 doc/plan/16-m5-memory.md。 */
export type MemoryEntry = {
  id: string
  text: string
  createdAt: number
  updatedAt: number
}

/**
 * `/api/memory` 各接口的响应：`entries` 是 M5 手动设定，`profile` 是自动整理的动态画像。
 * 记忆关闭时仍然返回原有内容，只是聊天请求不再注入、也不再注册检索工具。
 */
export type MemoryResponse = {
  enabled: boolean
  entries: MemoryEntry[]
  profile: string
  /** 记忆最近一次变化的时间；还没有任何记忆事件时为 null */
  updatedAt: number | null
}

/** `POST /api/memory` 和 `PATCH /api/memory/:id` 的请求体。 */
export type MemoryTextRequest = {
  text: string
}

/** `PATCH /api/memory/settings` 的请求体：记忆总开关。 */
export type MemorySettingsRequest = {
  enabled: boolean
}

/** `PUT /api/memory/profile` 的请求体：手动编辑动态画像，空串表示清空。 */
export type MemoryProfileRequest = {
  profile: string
}

/** `POST /api/memory/clear` 的清除范围：只清自动记忆，或者连手动设定一起清。 */
export type MemoryClearScope = 'auto' | 'all'

/** `POST /api/memory/clear` 的请求体。 */
export type MemoryClearRequest = {
  scope: MemoryClearScope
}

/** SSE 的每条 data。`index` 是这一块在一轮回答里的序号，一轮之内连续递增。 */
export type ChatEvent =
  | { type: 'start'; turnId: string; model: ModelRef }
  | { type: 'thinking_start'; index: number }
  | { type: 'thinking_delta'; index: number; delta: string }
  | { type: 'thinking_end'; index: number }
  | { type: 'text_start'; index: number }
  | { type: 'text_delta'; index: number; delta: string }
  | { type: 'text_end'; index: number }
  | { type: 'tool_start'; index: number; toolCallId: string; tool: string; input: JsonValue }
  /** 输出的增量，只追加 */
  | { type: 'tool_update'; index: number; output: string }
  | {
      type: 'tool_end'
      index: number
      status: ToolStatus
      exitCode: number | null
      durationMs: number
      /** 已截断的完整输出 */
      output: string
      /** 只有 web_search 带 */
      sources: SearchSource[] | null
      /** 只有 web_fetch 带 */
      pages: FetchedPage[] | null
    }
  /** 本轮累计用量 */
  | {
      type: 'usage'
      input: number
      output: number
      cacheRead: number
      cacheWrite: number
      cost: number
    }
  /** 会话标题，首轮出现 */
  | { type: 'title'; title: string }
  | {
      type: 'done'
      stopReason: 'end_turn' | 'max_tokens' | 'max_steps'
      replay: ReplayItem[]
      /** 本轮在工作区里新增或修改的文件 */
      files: OutputFile[]
    }
  /** 出错，流随即结束 */
  | { type: 'error'; kind: ChatErrorKind; message: string }
