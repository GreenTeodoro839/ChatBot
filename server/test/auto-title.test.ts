import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { acceptAutoTitle } from '../../shared/autoTitle.ts'

test('自动标题：空标题接受临时标题，再接受正式标题', () => {
  const first = acceptAutoTitle('临时标题', '', null, false)
  assert.deepEqual(first, { accepted: true, lastAuto: '临时标题' })
  const second = acceptAutoTitle('正式标题', '临时标题', first.lastAuto, false)
  assert.deepEqual(second, { accepted: true, lastAuto: '正式标题' })
})

test('自动标题：手动改名后立刻锁定，改回临时标题也不再接受', () => {
  // 先接受临时标题 A，手动改成 B，又改回 A；正式标题仍要被拒绝。
  const first = acceptAutoTitle('A', '', null, false)
  assert.equal(first.accepted, true)
  const locked = acceptAutoTitle('正式标题', 'A', first.lastAuto, true)
  assert.deepEqual(locked, { accepted: false, lastAuto: 'A' })
  // 没有显式锁定时，当前标题 B 与自动基线 A 不同，也应拒绝。
  assert.deepEqual(acceptAutoTitle('正式标题', 'B', 'A', false), {
    accepted: false,
    lastAuto: 'A',
  })
})

test('自动标题：重连重放两条事件时最终落到正式标题', () => {
  // 当前已经是临时标题，重放第一条只当作基线，第二条才替换。
  const replayedTemp = acceptAutoTitle('临时标题', '临时标题', null, false)
  assert.deepEqual(replayedTemp, { accepted: true, lastAuto: '临时标题' })
  const replayedFinal = acceptAutoTitle('正式标题', '临时标题', replayedTemp.lastAuto, false)
  assert.deepEqual(replayedFinal, { accepted: true, lastAuto: '正式标题' })
  // 当前已经是正式标题时，重放的临时标题不能把标题降回去。
  const staleTemp = acceptAutoTitle('临时标题', '正式标题', null, false)
  assert.equal(staleTemp.accepted, false)
  assert.deepEqual(acceptAutoTitle('正式标题', '正式标题', staleTemp.lastAuto, false), {
    accepted: true,
    lastAuto: '正式标题',
  })
})

test('自动标题：空标题事件和空白标题不接受', () => {
  assert.deepEqual(acceptAutoTitle('   ', '', null, false), { accepted: false, lastAuto: null })
  assert.deepEqual(acceptAutoTitle('', '临时标题', '临时标题', false), {
    accepted: false,
    lastAuto: '临时标题',
  })
})
