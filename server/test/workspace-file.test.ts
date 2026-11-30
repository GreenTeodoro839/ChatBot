import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { workspaceFileName } from '../../shared/workspaceFile.ts'

test('workspaceFileName 取工作区路径的最后一段', () => {
  assert.equal(workspaceFileName('output/报告.xlsx'), '报告.xlsx')
  assert.equal(workspaceFileName('report.pdf'), 'report.pdf')
  assert.equal(workspaceFileName('output/2026 数据/年度 汇总.csv'), '年度 汇总.csv')
  // 路径规范化之后不会有末尾斜杠，兜底仍然取到目录名
  assert.equal(workspaceFileName('output/'), 'output')
  assert.equal(workspaceFileName(''), '')
})
