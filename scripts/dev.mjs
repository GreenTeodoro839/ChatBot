// 同时启动聊天前端、管理后台前端和后端；任一进程退出或收到信号时一起结束。
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const rspack = fileURLToPath(new URL('../node_modules/.bin/rspack', import.meta.url))
const server = fileURLToPath(new URL('../server/src/main.ts', import.meta.url))

const children = [
  spawn(rspack, ['serve', '-c', 'rspack.config.ts'], { stdio: 'inherit', env: process.env }),
  spawn(rspack, ['serve', '-c', 'admin/rspack.config.ts'], {
    stdio: 'inherit',
    env: process.env,
  }),
  spawn(process.execPath, ['--watch', server], { stdio: 'inherit', env: process.env }),
]

const isRunning = (child) => child.exitCode === null && child.signalCode === null
let stopping = false

/** 子进程全部退出后结束，保留第一个非零退出码 */
const exitWhenDone = () => {
  if (children.every((child) => !isRunning(child))) {
    process.exit(process.exitCode ?? 0)
  }
}

const stop = () => {
  if (stopping) {
    return
  }
  stopping = true
  for (const child of children) {
    if (isRunning(child)) {
      child.kill('SIGTERM')
    }
  }
  // 三秒内还没退出就强杀
  setTimeout(() => {
    for (const child of children) {
      if (isRunning(child)) {
        child.kill('SIGKILL')
      }
    }
    exitWhenDone()
  }, 3000).unref()
}

for (const child of children) {
  child.on('exit', (code, signal) => {
    if (!stopping) {
      process.exitCode = code ?? (signal === null ? 0 : 1)
      stop()
    }
    exitWhenDone()
  })
  child.on('error', (error) => {
    process.stderr.write(`${error.message}\n`)
    process.exitCode = 1
    stop()
  })
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    stop()
  })
}
