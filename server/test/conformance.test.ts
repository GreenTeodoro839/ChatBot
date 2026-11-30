import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import {
  applyAction,
  checkInvariants,
  INVARIANTS,
  loadInitial,
  type Action,
  type InitialState,
  type ModelState,
} from '../../conformance/fsm-model.ts'

/**
 * Android 防脱节地基的三层检查，全部纳入 pnpm test：
 * 1. 协议清单与 shared/ 类型、server/src/http/ 路由一致；
 * 2. 跨语言向量与 TypeScript 参考实现逐字节一致；
 * 3. fsm-traces.json 的动作序列在状态机模型下满足 5 条不变量。
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

const runNode = (args: string[]) =>
  spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8' })

type TraceStep = { action: string } & Record<string, unknown>
type TraceExpectation = { path: string; equals: unknown }
type Trace = {
  name: string
  description: string
  initial: InitialState
  steps: TraceStep[]
  expect: TraceExpectation[]
}
type TraceFile = {
  version: number
  model: string
  invariants: string[]
  traces: Trace[]
}

const loadTraces = (): TraceFile =>
  JSON.parse(readFileSync(path.join(ROOT, 'conformance', 'fsm-traces.json'), 'utf8')) as TraceFile

const toAction = (step: TraceStep): Action => {
  const { action, ...params } = step
  return { type: action, ...params } as Action
}

const readPath = (value: unknown, pathText: string): unknown => {
  let current = value
  for (const segment of pathText.split('.')) {
    if (Array.isArray(current)) {
      current = current[Number(segment)]
      continue
    }
    if (typeof current === 'object' && current !== null) {
      current = (current as Record<string, unknown>)[segment]
      continue
    }
    return undefined
  }
  return current
}

const assertInvariants = (state: ModelState, label: string): void => {
  const checks = checkInvariants(state)
  for (const name of INVARIANTS) {
    assert.equal(checks[name], true, `${label} 违反不变量 ${name}`)
  }
}

const REQUIRED_TRACES = [
  'normal-send-complete',
  'disconnect-before-start-404-rollback',
  'disconnect-after-start-reconnect-converge',
  'reconnect-empty-stream-after-persisted',
  'switch-session-drops-old-events',
  'web-concurrent-stop',
  'conflict-409-rollback',
]

test('协议清单与 shared/ 类型和 http 路由一致', () => {
  const result = runNode(['scripts/check-protocol-contract.mjs'])
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  assert.match(result.stdout, /协议清单一致/)
})

test('跨语言向量与 TypeScript 参考实现逐字节一致', () => {
  const result = runNode(['conformance/generate-vectors.ts', '--check'])
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  assert.match(result.stdout, /与参考实现一致/)
})

test('fsm-traces 的每一步都满足 5 条不变量', () => {
  const file = loadTraces()
  assert.equal(file.version, 1)
  assert.equal(file.model, 'conformance/session_fsm.qnt')
  assert.deepEqual([...file.invariants].sort(), [...INVARIANTS].sort())

  const names = file.traces.map((trace) => trace.name)
  for (const required of REQUIRED_TRACES) {
    assert.ok(names.includes(required), `缺少边界 trace：${required}`)
  }

  for (const trace of file.traces) {
    let state = loadInitial(trace.initial)
    assertInvariants(state, `${trace.name} 初始状态`)
    trace.steps.forEach((step, index) => {
      const label = `${trace.name} 第 ${index + 1} 步 ${step.action}`
      try {
        state = applyAction(state, toAction(step))
      } catch (error) {
        assert.fail(`${label} 不能执行：${error instanceof Error ? error.message : String(error)}`)
      }
      assertInvariants(state, label)
    })
    for (const expectation of trace.expect) {
      assert.deepEqual(
        readPath(state, expectation.path),
        expectation.equals,
        `${trace.name} 结束状态 ${expectation.path} 不符`
      )
    }
  }
})

test('Quint 模型声明了 trace 用到的动作和全部不变量', () => {
  const source = readFileSync(path.join(ROOT, 'conformance', 'session_fsm.qnt'), 'utf8')
  assert.match(source, /module session_fsm\b/)
  for (const name of INVARIANTS) {
    assert.match(source, new RegExp(`val ${name}\\b`), `Quint 里缺少不变量 ${name}`)
  }
  const actions = new Set(
    loadTraces().traces.flatMap((trace) => trace.steps.map((step) => step.action))
  )
  for (const action of actions) {
    assert.match(source, new RegExp(`action ${action}\\b`), `Quint 里缺少动作 ${action}`)
  }
})
