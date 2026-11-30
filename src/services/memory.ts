import type {
  MemoryClearRequest,
  MemoryClearScope,
  MemoryProfileRequest,
  MemoryResponse,
  MemorySettingsRequest,
  MemoryTextRequest,
} from '../../shared/protocol.js'
import { getJson, postJson, request } from './api/client.js'

const memoryPath = (id: string) => `/api/memory/${encodeURIComponent(id)}`

const readMemory = async (response: Response): Promise<MemoryResponse> =>
  (await response.json()) as MemoryResponse

const textBody = (text: string): MemoryTextRequest => ({ text })

const jsonRequest = (path: string, method: string, body: unknown): Promise<Response> =>
  request(path, {
    method,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  })

/** GET /api/memory：按添加的先后排列，最先添加的在最前。 */
export const loadMemory = (signal?: AbortSignal): Promise<MemoryResponse> =>
  getJson<MemoryResponse>('/api/memory', signal)

/** POST /api/memory：添加一条，返回更新后的完整列表。 */
export const addMemory = async (text: string): Promise<MemoryResponse> =>
  readMemory(await postJson('/api/memory', textBody(text)))

/** PATCH /api/memory/:id：改文本，返回更新后的完整列表。 */
export const updateMemory = async (id: string, text: string): Promise<MemoryResponse> =>
  readMemory(await jsonRequest(memoryPath(id), 'PATCH', textBody(text)))

/** DELETE /api/memory/:id：删除一条；这条已经不在时也算成功。 */
export const deleteMemory = async (id: string): Promise<void> => {
  await request(memoryPath(id), { method: 'DELETE' })
}

/** PATCH /api/memory/settings：记忆总开关；从关到开时后端推进会话水位。 */
export const setMemoryEnabled = async (enabled: boolean): Promise<MemoryResponse> =>
  readMemory(
    await jsonRequest('/api/memory/settings', 'PATCH', { enabled } satisfies MemorySettingsRequest)
  )

/** PUT /api/memory/profile：手动编辑动态画像，空串表示清空。 */
export const saveMemoryProfile = async (profile: string): Promise<MemoryResponse> =>
  readMemory(
    await jsonRequest('/api/memory/profile', 'PUT', { profile } satisfies MemoryProfileRequest)
  )

/** POST /api/memory/clear：清自动记忆或连手动设定一起清，返回更新后的完整状态。 */
export const clearMemory = async (scope: MemoryClearScope): Promise<MemoryResponse> =>
  readMemory(await jsonRequest('/api/memory/clear', 'POST', { scope } satisfies MemoryClearRequest))

/** POST /api/memory/distill：立即整理已冷却的对话；204 表示没有待整理内容，返回 null。 */
export const distillMemory = async (): Promise<MemoryResponse | null> => {
  const response = await request('/api/memory/distill', {
    method: 'POST',
    headers: { Accept: 'application/json' },
  })
  return response.status === 204 ? null : readMemory(response)
}
