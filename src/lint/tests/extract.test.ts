import assert from 'node:assert/strict'
import { test } from 'node:test'
import { extractBlocks } from '../extract.js'

const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <style>
    .a { color: red; }
  </style>
  <script src="https://cdn.example/x.js"></script>
  <script type="application/json">{"a": 1}</script>
  <script type="importmap">{"imports": {}}</script>
  <script type="application/ld+json">{"@context": "https://schema.org"}</script>
  <script type="text/plain" id="data">raw data</script>
</head>
<body>
  <script>
    let a = 1
  </script>
  <script type="module">
    export const b = 2
  </script>
  <script type="text/javascript; charset=utf-8">
    const c = 3
  </script>
  <style type="text/css">
    .b { color: blue; }
  </style>
</body>
</html>`

test('extract: 只提取合法 JS 与 CSS 块，排除 src/JSON/importmap/JSON-LD/text-plain', () => {
  const blocks = extractBlocks(html)
  assert.deepEqual(
    blocks.map((b) => [b.id, b.kind, b.module, b.filePath]),
    [
      ['block-0', 'css', false, 'block-0.css'],
      ['block-1', 'javascript', false, 'block-1.cjs'],
      ['block-2', 'javascript', true, 'block-2.mjs'],
      ['block-3', 'javascript', false, 'block-3.cjs'],
      ['block-4', 'css', false, 'block-4.css'],
    ]
  )
})

test('extract: 代码块内容直接 slice 原始 HTML，偏移保留 LF/CRLF/Emoji', () => {
  const blocks = extractBlocks(html)
  for (const block of blocks) {
    assert.equal(html.slice(block.startOffset, block.endOffset), block.content)
    // 起始偏移指向 startTag 之后，结束偏移指向 endTag 之前
    assert.ok(block.tagName === 'script' || block.tagName === 'style')
  }
  assert.equal(blocks[1]?.content, '\n    let a = 1\n  ')
  const crlf =
    '<html><body>\r\n<script>\r\nlet a = 1\r\n</script>\r\n<style>\r\n.a{}\r\n</style></body></html>'
  const blocks2 = extractBlocks(crlf)
  assert.equal(blocks2.length, 2)
  assert.equal(blocks2[0]?.content, '\r\nlet a = 1\r\n')
  assert.equal(
    crlf.slice(blocks2[0]?.startOffset ?? 0, blocks2[0]?.endOffset ?? 0),
    '\r\nlet a = 1\r\n'
  )
  assert.equal(crlf.slice(blocks2[1]?.startOffset ?? 0, blocks2[1]?.endOffset ?? 0), '\r\n.a{}\r\n')
})

test('extract: 缺结束标签的 script 内容到文档末尾', () => {
  const incomplete = '<body><script>var a = 1'
  const blocks = extractBlocks(incomplete)
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0]?.content, 'var a = 1')
  assert.equal(blocks[0]?.startOffset, incomplete.indexOf('var'))
  assert.equal(blocks[0]?.endOffset, incomplete.length)
})

test('extract: 纯数据块/外部脚本/空 style 不产生代码块', () => {
  const none = `<html><head>
    <script src="a.js"></script>
    <script type="application/json">{"a":1}</script>
    <script type="importmap">{}</script>
    <script type="application/ld+json">{}</script>
    <style></style>
    <style>   </style>
  </head><body></body></html>`
  assert.deepEqual(extractBlocks(none), [])
})

test('extract: 空 HTML / 不完整 HTML 不抛错', () => {
  assert.deepEqual(extractBlocks(''), [])
  assert.deepEqual(extractBlocks('<div><p>hello'), [])
})
