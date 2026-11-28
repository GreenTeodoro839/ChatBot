import { strict as assert } from 'node:assert'
import type { ServerResponse } from 'node:http'
import { after, before, test } from 'node:test'
import { createLocalFetch, type LocalFetchOptions } from '../src/search/local.ts'
import { SearchTimeoutError } from '../src/search/types.ts'
import { startFakeUpstream, type FakeUpstream } from './fake-upstream.ts'

/** 本地抓取：用两个本地假服务核对传输、编码和 HTML 转 Markdown。 */

let main: FakeUpstream
let other: FakeUpstream

const htmlResponse = (
  res: ServerResponse,
  html: string,
  contentType = 'text/html; charset=utf-8'
) => {
  res.writeHead(200, { 'content-type': contentType })
  res.end(html)
}

const articleHtml = `<!doctype html>
<html>
<head>
  <title>测试标题</title>
  <style>.x { color: red }</style>
  <script>console.log('不该出现')</script>
</head>
<body>
  <header>页头导航</header>
  <nav>站内导航</nav>
  <main>
    <h2>小节</h2>
    <p>正文 <a href="https://example.com/x">链接</a></p>
    <pre><code>const x = 1</code></pre>
    <table>
      <thead><tr><th>名称</th><th>值</th></tr></thead>
      <tbody><tr><td>甲</td><td>1</td></tr></tbody>
    </table>
  </main>
  <aside>侧栏</aside>
  <form>表单</form>
  <footer>页脚</footer>
</body>
</html>`

/** GBK 里的「中文」是 D6 D0 CE C4，用字节直接拼出来，不引编码库。 */
const gbkPage = (meta: boolean): Buffer =>
  Buffer.concat([
    Buffer.from(
      `<!doctype html><html><head>${meta ? '<meta charset="gbk">' : ''}<title>GBK page</title></head><body><p>`,
      'ascii'
    ),
    Buffer.from([0xd6, 0xd0, 0xce, 0xc4]),
    Buffer.from('</p></body></html>', 'ascii'),
  ])

const fetchImpl = (overrides: LocalFetchOptions = {}) =>
  createLocalFetch({ timeoutMs: 1000, ...overrides })

before(async () => {
  other = await startFakeUpstream(async ({ res }) => {
    htmlResponse(res, '<title>跨源目标</title><p>到了</p>')
  })

  main = await startFakeUpstream(async ({ request, res }) => {
    if (request.path === '/html') {
      htmlResponse(res, articleHtml)
      return
    }
    if (request.path === '/no-title') {
      htmlResponse(res, '<p>没有标题</p>')
      return
    }
    if (request.path === '/gbk-header') {
      res.writeHead(200, { 'content-type': 'text/html; charset=gbk' })
      res.end(gbkPage(false))
      return
    }
    if (request.path === '/gbk-meta') {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end(gbkPage(true))
      return
    }
    if (request.path === '/plain') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('原样文本\n第二行')
      return
    }
    if (request.path === '/json') {
      res.writeHead(200, { 'content-type': 'application/problem+json' })
      res.end('{"ok":true}')
      return
    }
    if (request.path === '/pdf') {
      res.writeHead(200, { 'content-type': 'application/pdf' })
      res.end('%PDF-1.4')
      return
    }
    if (request.path === '/no-type') {
      res.writeHead(200)
      res.end('<p>x</p>')
      return
    }
    if (request.path === '/missing') {
      res.writeHead(404, { 'content-type': 'text/plain' })
      res.end('not found')
      return
    }
    if (request.path === '/relative') {
      res.writeHead(302, { location: '/html' })
      res.end()
      return
    }
    if (request.path === '/cross') {
      res.writeHead(301, { location: `${other.url}/target` })
      res.end()
      return
    }
    if (request.path === '/chain') {
      res.writeHead(307, { location: '/chain' })
      res.end()
      return
    }
    if (request.path === '/too-large') {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '6000000' })
      res.end('x')
      return
    }
    if (request.path === '/stream') {
      res.writeHead(200, { 'content-type': 'text/plain', 'transfer-encoding': 'chunked' })
      for (let index = 0; index < 10; index += 1) {
        res.write('a'.repeat(200))
      }
      res.end()
      return
    }
    if (request.path === '/slow') {
      await new Promise((resolve) => setTimeout(resolve, 300))
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('late')
      return
    }
    if (request.path === '/scripts') {
      htmlResponse(
        res,
        `<html><head><script>var leaked = "${'x'.repeat(100_000)}"</script></head><body><p>可见正文</p></body></html>`
      )
      return
    }
    if (request.path === '/deep') {
      htmlResponse(res, `${'<div>'.repeat(600)}正文${'</div>'.repeat(600)}`)
      return
    }
    if (request.path === '/article-header') {
      htmlResponse(
        res,
        `<!doctype html><html><head><title>文章页</title></head><body>
          <header>页面头</header>
          <aside>页面侧栏</aside>
          <article>
            <header><h1>文章标题</h1><p>作者与日期</p></header>
            <p>文章正文</p>
            <footer>文章脚注</footer>
          </article>
          <footer>页面脚</footer>
          <form>页面表单</form>
          <nav>页面导航</nav>
        </body></html>`
      )
      return
    }
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('unknown')
  })
})

after(async () => {
  await main.close()
  await other.close()
})

test('HTML 转 Markdown：标题、链接、代码块、表格，导航等被去掉', async () => {
  const page = await fetchImpl().fetch(`${main.url}/html`)
  assert.equal(page.title, '测试标题')
  assert.match(page.content, /## 小节/)
  assert.match(page.content, /正文 \[链接\]\(https:\/\/example\.com\/x\)/)
  assert.match(page.content, /```\nconst x = 1\n```/)
  assert.match(page.content, /\| 名称\s+\| 值\s+\|/)
  assert.match(page.content, /\| --- \| --- \|/)
  assert.match(page.content, /甲/)
  for (const noise of ['页头导航', '站内导航', '侧栏', '表单', '页脚', '不该出现', 'color: red']) {
    assert.equal(page.content.includes(noise), false, `${noise} 应该被去掉`)
  }
  const request = main.requests.at(-1)
  assert.match(request?.headers['user-agent'] ?? '', /ChatBot/)
  assert.equal(request?.headers.cookie, undefined)
})

test('article 里面的 header/footer 保留，页面级的页面框架去掉', async () => {
  const page = await fetchImpl().fetch(`${main.url}/article-header`)
  for (const kept of ['文章标题', '作者与日期', '文章正文', '文章脚注']) {
    assert.match(page.content, new RegExp(kept))
  }
  for (const removed of ['页面头', '页面侧栏', '页面脚', '页面表单', '页面导航']) {
    assert.equal(page.content.includes(removed), false, `${removed} 应该被去掉`)
  }
})

test('HTML 没有标题时返回空标题，由工具回退到请求网址', async () => {
  const page = await fetchImpl().fetch(`${main.url}/no-title`)
  assert.equal(page.title, '')
  assert.match(page.content, /没有标题/)
})

test('charset 在响应头里：GBK 页面正确解码', async () => {
  const page = await fetchImpl().fetch(`${main.url}/gbk-header`)
  assert.equal(page.title, 'GBK page')
  assert.match(page.content, /中文/)
})

test('charset 只在 meta 里：GBK 页面正确解码', async () => {
  const page = await fetchImpl().fetch(`${main.url}/gbk-meta`)
  assert.match(page.content, /中文/)
})

test('纯文本和 +json 原样返回，标题为空', async () => {
  const text = await fetchImpl().fetch(`${main.url}/plain`)
  assert.equal(text.content, '原样文本\n第二行')
  assert.equal(text.title, '')

  const json = await fetchImpl().fetch(`${main.url}/json`)
  assert.equal(json.content, '{"ok":true}')
  assert.equal(json.title, '')
})

test('重定向：相对地址和跨源都跟，最多 5 跳', async () => {
  const relative = await fetchImpl().fetch(`${main.url}/relative`)
  assert.equal(relative.title, '测试标题')

  const cross = await fetchImpl().fetch(`${main.url}/cross`)
  assert.equal(cross.title, '跨源目标')
  assert.match(cross.content, /到了/)

  await assert.rejects(fetchImpl().fetch(`${main.url}/chain`), /重定向超过 5 次/)
})

test('Content-Length 超限直接报错，流式超限读到上限停', async () => {
  await assert.rejects(fetchImpl().fetch(`${main.url}/too-large`), /网页超过 5000000 字节/)

  const page = await fetchImpl({ maxBytes: 1000 }).fetch(`${main.url}/stream`)
  assert.equal(page.content.length, 1000)
})

test('PDF 和没有 Content-Type 的响应被拒', async () => {
  await assert.rejects(fetchImpl().fetch(`${main.url}/pdf`), /不支持的内容类型/)
  await assert.rejects(fetchImpl().fetch(`${main.url}/no-type`), /没有 Content-Type/)
})

test('目标网页 404 报错并带上状态码', async () => {
  await assert.rejects(fetchImpl().fetch(`${main.url}/missing`), (error: unknown) => {
    assert.ok(error instanceof Error)
    assert.match(error.message, /404（找不到页面）/)
    return true
  })
})

test('超时抛 SearchTimeoutError', async () => {
  await assert.rejects(fetchImpl({ timeoutMs: 50 }).fetch(`${main.url}/slow`), SearchTimeoutError)
})

test('脚本块整段去掉后再截断，不会转出 JS 文本', async () => {
  const page = await fetchImpl({ maxSourceChars: 200 }).fetch(`${main.url}/scripts`)
  assert.match(page.content, /可见正文/)
  assert.equal(page.content.includes('leaked'), false)
  assert.equal(page.content.includes('xxxx'), false)
})

test('嵌套超过 512 层不转换', async () => {
  const page = await fetchImpl().fetch(`${main.url}/deep`)
  assert.equal(page.content, '[网页 HTML 嵌套过深，已跳过转换]')
})

test('网址校验：只允许 http/https，不能带凭据，长度不超过 2048', async () => {
  await assert.rejects(fetchImpl().fetch('ftp://example.com/file'), /只支持 http 和 https/)
  await assert.rejects(fetchImpl().fetch('https://user:pass@example.com/'), /不能带用户名和密码/)
  await assert.rejects(
    fetchImpl().fetch(`https://example.com/${'a'.repeat(2048)}`),
    /超过 2048 个字符/
  )
})
