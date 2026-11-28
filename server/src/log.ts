/** 后端日志。只写 stdout，调用方负责不传密钥、口令和请求体。 */

export type Logger = {
  info: (message: string) => void
  error: (message: string) => void
  request: (method: string, path: string, status: number, durationMs: number) => void
}

const write = (message: string): void => {
  process.stdout.write(`${message}\n`)
}

export const createLogger = (sink: (message: string) => void = write): Logger => ({
  info: (message) => sink(message),
  error: (message) => sink(`error: ${message}`),
  request: (method, path, status, durationMs) => {
    sink(`${method} ${path} ${status} ${Math.round(durationMs)}ms`)
  },
})

export const logger = createLogger()
