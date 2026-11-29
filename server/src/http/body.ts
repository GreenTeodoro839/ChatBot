/** JSON 请求体读取，上限 64 MB。 */

export const DEFAULT_BODY_LIMIT = 64 * 1024 * 1024

export type BodyResult =
  | { ok: true; value: unknown }
  | { ok: false; status: 400 | 413; message: string }

const readBody = async (request: Request, limit: number): Promise<BodyResult | Buffer> => {
  const header = request.headers.get('content-length')
  if (header !== null) {
    const length = Number(header)
    if (Number.isFinite(length) && length > limit) {
      return { ok: false, status: 413, message: '请求体太大' }
    }
  }
  if (!request.body) {
    return { ok: false, status: 400, message: '请求体不能为空' }
  }
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }
      if (!value) {
        continue
      }
      total += value.byteLength
      if (total > limit) {
        await reader.cancel().catch(() => undefined)
        return { ok: false, status: 413, message: '请求体太大' }
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  if (total === 0) {
    return { ok: false, status: 400, message: '请求体不能为空' }
  }
  return Buffer.concat(
    chunks.map((chunk) => Buffer.from(chunk)),
    total
  )
}

export type RawBodyResult =
  | { ok: true; data: Buffer }
  | { ok: false; status: 400 | 413; message: string }

/** 原始字节的请求体，用于上传附件。空请求体是合法的（空文件）。 */
export const readRawBody = async (
  request: Request,
  limit: number = DEFAULT_BODY_LIMIT
): Promise<RawBodyResult> => {
  const header = request.headers.get('content-length')
  if (header !== null) {
    const length = Number(header)
    if (Number.isFinite(length) && length > limit) {
      return { ok: false, status: 413, message: '请求体太大' }
    }
  }
  if (!request.body) {
    return { ok: true, data: Buffer.alloc(0) }
  }
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }
      if (!value) {
        continue
      }
      total += value.byteLength
      if (total > limit) {
        await reader.cancel().catch(() => undefined)
        return { ok: false, status: 413, message: '请求体太大' }
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return {
    ok: true,
    data: Buffer.concat(
      chunks.map((chunk) => Buffer.from(chunk)),
      total
    ),
  }
}

export const readJsonBody = async (
  request: Request,
  limit: number = DEFAULT_BODY_LIMIT
): Promise<BodyResult> => {
  const body = await readBody(request, limit)
  if (Buffer.isBuffer(body)) {
    try {
      return { ok: true, value: JSON.parse(body.toString('utf8')) as unknown }
    } catch {
      return { ok: false, status: 400, message: '请求体不是合法的 JSON' }
    }
  }
  return body
}
