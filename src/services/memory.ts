import type { MemoryResponse, MemoryTextRequest } from '../../shared/protocol.js'
import { getJson, postJson, request } from './api/client.js'

const memoryPath = (id: string) => `/api/memory/${encodeURIComponent(id)}`

const readMemory = async (response: Response): Promise<MemoryResponse> =>
  (await response.json()) as MemoryResponse

const textBody = (text: string): MemoryTextRequest => ({ text })

/** GET /api/memory：按添加的先后排列，最先添加的在最前。 */
export const loadMemory = (signal?: AbortSignal): Promise<MemoryResponse> =>
  getJson<MemoryResponse>('/api/memory', signal)

/** POST /api/memory：添加一条，返回更新后的完整列表。 */
export const addMemory = async (text: string): Promise<MemoryResponse> =>
  readMemory(await postJson('/api/memory', textBody(text)))

/** PATCH /api/memory/:id：改文本，返回更新后的完整列表。 */
export const updateMemory = async (id: string, text: string): Promise<MemoryResponse> =>
  readMemory(
    await request(memoryPath(id), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(textBody(text)),
    })
  )

/** DELETE /api/memory/:id：删除一条；这条已经不在时也算成功。 */
export const deleteMemory = async (id: string): Promise<void> => {
  await request(memoryPath(id), { method: 'DELETE' })
}
