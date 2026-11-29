import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { rspack } from '@rspack/core'
import { createConfig } from '../../rspack.config.ts'

test('开发服务器只为 /s/<会话 id> 回退到首页', () => {
  const devServer = createConfig().devServer
  if (typeof devServer !== 'object' || devServer === null) {
    assert.fail('devServer 配置缺失')
  }
  const fallback = devServer.historyApiFallback
  if (fallback === undefined || typeof fallback !== 'object') {
    assert.fail('historyApiFallback 配置缺失')
  }
  const rewrites = fallback.rewrites ?? []
  assert.equal(rewrites.length, 2)
  const [sessionRule, otherRule] = rewrites
  assert.equal(sessionRule.to, '/index.html')
  assert.equal(sessionRule.from.test('/s/mx1quw03-byt48o5vsjo'), true)
  assert.equal(sessionRule.from.test('/s/-bad'), false)
  assert.equal(sessionRule.from.test('/foo'), false)
  // 其余路径原样，不变成页面
  assert.equal(otherRule.from.test('/foo'), true)
  assert.equal(typeof otherRule.to, 'function')
})

test('开发时首页补根目录 base，生产构建不加（测试在开发模式下运行）', () => {
  const html = createConfig().plugins?.find(
    (plugin) => plugin instanceof rspack.HtmlRspackPlugin
  ) as unknown as { _args?: [{ base?: string }] } | undefined
  assert.equal(html?._args?.[0]?.base, '/')
})
