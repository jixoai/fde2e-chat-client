/**
 * 会话引用渲染纯函数探针（Node，无浏览器；tsc 编译到临时目录后导入）：
 *   node scripts/session-ref-probe.mjs
 *
 * 覆盖：
 * 1) formatSessionRef / escapeSessionRefTitle：] 转义、换行→空格、trim 往返；
 * 2) parseSessionRefUrl / parseSessionRefLink：`#id`、`#TITLE`、空 id/空白 id/超长 id、普通 #heading 锚点不误判；
 * 3) resolveSessionRef：命中（优先当前会话标题）、未命中（纯标题文本）；
 * 4) splitSessionRefs：普通文本/引用混合、转义 `\]`、换行保留、非引用形式（http 目标、非法 id）不误判；
 * 5) toMdAst：link→sessionRef/sessionRefMissing 节点替换、嵌套/强调内文本提取、代码内不替换、
 *    citation 不回归、disableLink 与 resolver 组合、未传 resolver 保持旧行为；
 * 6) 源码静态断言：SessionRefChip 含 IconMessageOutline16/selectSession/role=link/data-testid，
 *    MarkdownAstRenderer 有 case 'sessionRef'/'sessionRefMissing'，UserMessage 使用 splitSessionRefs，
 *    调用点（AssistantMessage/ReplyArea/UserMessage）订阅 sessions 并传 sessionList。
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createServer } from 'node:http'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(root, 'tmp', 'session-ref-probe-build')
rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })

execFileSync(
  path.join(root, 'node_modules', '.bin', 'tsc'),
  [
    '--ignoreConfig',
    path.join(root, 'src/env.d.ts'),
    path.join(root, 'src/services/markdown/sessionRef.ts'),
    path.join(root, 'src/services/markdown/parse.ts'),
    '--outDir',
    outDir,
    '--rootDir',
    path.join(root, 'src'),
    '--module',
    'NodeNext',
    '--moduleResolution',
    'NodeNext',
    '--target',
    'ESNext',
    '--skipLibCheck',
    '--lib',
    'DOM,DOM.Iterable,ESNext',
  ],
  { cwd: root, stdio: 'inherit' }
)

const mod = await import(pathToFileURL(path.join(outDir, 'services/markdown/sessionRef.js')).href)
const parse = await import(pathToFileURL(path.join(outDir, 'services/markdown/parse.js')).href)
process.on('exit', () => {
  rmSync(outDir, { recursive: true, force: true })
})

let passed = 0
const check = (name, fn) => {
  fn()
  passed += 1
  console.log(`PASS ${name}`)
}

const {
  formatSessionRef,
  escapeSessionRefTitle,
  unescapeSessionRefTitle,
  parseSessionRefUrl,
  parseSessionRefLink,
  resolveSessionRef,
  splitSessionRefs,
  splitSessionRefText,
} = mod
const { toMdAst } = parse

const SESSIONS = new Map([
  ['abc-123', { id: 'abc-123', title: '周报计划' }],
  [
    '11111111-2222-3333-4444-555555555555',
    { id: '11111111-2222-3333-4444-555555555555', title: 'UUID 会话' },
  ],
  ['s_1', { id: 's_1', title: '下划线会话' }],
])
const resolve = (id) => SESSIONS.get(id) ?? null

// ---------------------------------------------------------------------------
// 1. 格式与转义
// ---------------------------------------------------------------------------
check('formatSessionRef 基本格式', () => {
  assert.equal(formatSessionRef({ id: 'abc-123', title: '周报计划' }), '[#周报计划](#abc-123)')
  assert.equal(escapeSessionRefTitle('周报计划'), '周报计划')
})

check('formatSessionRef 实体转义 ] 与换行、trim', () => {
  const formatted = formatSessionRef({ id: 'abc-123', title: 'A]B\nC\r\nD' })
  assert.equal(formatted, '[#A&#93;B C D](#abc-123)')
  assert.equal(unescapeSessionRefTitle('A&#93;B C D'), 'A]B C D')
  assert.equal(escapeSessionRefTitle('  前后空白  '), '前后空白')
  // `[` 与 `\` 及 Markdown 行内语法字符都实体化，避免标题破坏链接解析
  assert.equal(escapeSessionRefTitle('含[左括号'), '含&#91;左括号')
  assert.equal(escapeSessionRefTitle('含\\]标题'), '含&#92;&#93;标题')
  assert.equal(escapeSessionRefTitle('**粗体**'), '&#42;&#42;粗体&#42;&#42;')
  assert.equal(unescapeSessionRefTitle('含&#92;&#93;标题'), '含\\]标题')
})

check('unescapeSessionRefTitle 非法实体不抛且原样保留（渲染期防白屏）', () => {
  // 超出 Unicode 码点 / 非可打印 ASCII / 超长数字 / HTML 十六进制实体：绝不抛 RangeError，保留字面
  for (const raw of [
    'x&#99999999;y',
    'x&#1114112;y',
    'x&#0;y',
    'x&#1;y',
    'x&#31;y',
    'x&#127;y',
    'x&#x41;y',
    'x&#99999999999999999999;y',
    'x&#;y',
    'x&#abc;y',
    'x&#-1;y',
  ]) {
    assert.equal(unescapeSessionRefTitle(raw), raw, `非法实体原样保留: ${raw}`)
  }
  // 合法可打印 ASCII 仍解码
  assert.equal(unescapeSessionRefTitle('&#91;x&#93; &#42;'), '[x] *')
  // 渲染入口 splitSessionRefs 对含非法实体的用户消息文本不抛（此前为 P1 白屏回归）
  const split = splitSessionRefs('看 [#x&#99999999;y](#abc-123) 完')
  assert.equal(split.length, 3)
  assert.deepEqual(split[1], { type: 'ref', sessionId: 'abc-123', title: 'x&#99999999;y' })
  assert.equal(splitSessionRefs('[#x&#1114112;](#ok)')[0].title, 'x&#1114112;')
})

check('format→parse 往返（含 ]、[、\\]、换行、emoji、多 ]、强调）', () => {
  for (const title of [
    '周报计划',
    'A]B',
    '含 ] 和 ]] 的标题',
    '含[左括号',
    '含[左右]括号',
    '含\\]反斜杠组合',
    '**粗体** 标题',
    '`code` 标题',
    '多行\n标题',
    'emoji 🚀 标题',
  ]) {
    const url = `#${'abc-123'}`
    const formatted = formatSessionRef({ id: 'abc-123', title })
    const match = formatted.match(/^\[#((?:\\.|[^\]])*)\]\(#(.+)\)$/)
    assert.ok(match, `格式可被解析: ${formatted}`)
    // Markdown AST 路径：mdast 已解码实体，nodeText 给到的是解码后文本
    const decoded = unescapeSessionRefTitle(match[1])
    const parsed = parseSessionRefLink(url, `#${decoded}`)
    assert.deepEqual(parsed, { sessionId: 'abc-123', title: decoded })
    // 原文往返：实体解码后还原标题（换行已折成空格并 trim）
    const clean = title.replace(/\r\n|\r|\n/g, ' ').trim()
    assert.equal(decoded, clean, `实体解码还原标题: ${JSON.stringify(decoded)} vs ${JSON.stringify(clean)}`)
    assert.equal(parsed.title, clean)
    // 纯文本路径（用户消息气泡等）：splitSessionRefs 解码实体
    assert.deepEqual(splitSessionRefs(formatted), [
      { type: 'ref', sessionId: 'abc-123', title: clean },
    ])
  }
})

// ---------------------------------------------------------------------------
// 2. URL / 链接解析
// ---------------------------------------------------------------------------
check('parseSessionRefUrl 合法与非法 id', () => {
  assert.equal(parseSessionRefUrl('#abc-123'), 'abc-123')
  assert.equal(
    parseSessionRefUrl('#11111111-2222-3333-4444-555555555555'),
    '11111111-2222-3333-4444-555555555555'
  )
  assert.equal(parseSessionRefUrl('#'), null)
  assert.equal(parseSessionRefUrl('abc-123'), null)
  assert.equal(parseSessionRefUrl('#has space'), null)
  assert.equal(parseSessionRefUrl('#has\ttab'), null)
  assert.equal(parseSessionRefUrl(`#${'a'.repeat(256)}`), 'a'.repeat(256))
  assert.equal(parseSessionRefUrl(`#${'a'.repeat(257)}`), null)
})

check('parseSessionRefLink 普通 #heading 锚点不误判', () => {
  // 页内锚点：[章节](#heading) 文本不以 # 开头
  assert.equal(parseSessionRefLink('#heading', '章节'), null)
  // 即便文本以 # 开头，raw 是页内锚点且... 按规则 url 合法则视为引用（由 resolver 决定存在性）
  assert.deepEqual(parseSessionRefLink('#heading', '#heading'), {
    sessionId: 'heading',
    title: 'heading',
  })
  // 空锚点
  assert.equal(parseSessionRefLink('#', '#标题'), null)
  // 非 # url
  assert.equal(parseSessionRefLink('https://example.com', '#周报计划'), null)
  assert.equal(parseSessionRefLink('#abc-123', '周报计划'), null)
})

check('parseSessionRefLink 实体解码与 trim 标题', () => {
  // Markdown AST 路径文本已解码实体；纯文本路径（splitSessionRefs）用 unescapeSessionRefTitle 解码
  assert.deepEqual(parseSessionRefLink('#abc-123', '#周报]计划'), {
    sessionId: 'abc-123',
    title: '周报]计划',
  })
  assert.deepEqual(parseSessionRefLink('#abc-123', '#含[左括号'), {
    sessionId: 'abc-123',
    title: '含[左括号',
  })
  assert.deepEqual(parseSessionRefLink('#abc-123', '# 标题 '), {
    sessionId: 'abc-123',
    title: '标题',
  })
})

// ---------------------------------------------------------------------------
// 3. resolver 存在性
// ---------------------------------------------------------------------------
check('resolveSessionRef 命中→芯片（优先当前会话标题）', () => {
  assert.deepEqual(resolveSessionRef({ sessionId: 'abc-123', title: '旧标题' }, resolve), {
    kind: 'chip',
    id: 'abc-123',
    title: '周报计划',
  })
  // resolver 返回空标题时回退引用标题
  assert.deepEqual(
    resolveSessionRef({ sessionId: 'abc-123', title: '引用标题' }, () => ({
      id: 'abc-123',
      title: '',
    })),
    { kind: 'chip', id: 'abc-123', title: '引用标题' }
  )
})

check('resolveSessionRef 未命中→纯文本', () => {
  assert.deepEqual(resolveSessionRef({ sessionId: 'missing', title: '已删除会话' }, resolve), {
    kind: 'text',
    text: '已删除会话',
  })
})

// ---------------------------------------------------------------------------
// 4. splitSessionRefs
// ---------------------------------------------------------------------------
check('splitSessionRefs 混合分段与换行保留', () => {
  const input = '第一行\n请参考 [#周报计划](#abc-123) 继续\n末尾'
  assert.deepEqual(splitSessionRefs(input), [
    { type: 'text', text: '第一行\n请参考 ' },
    { type: 'ref', sessionId: 'abc-123', title: '周报计划' },
    { type: 'text', text: ' 继续\n末尾' },
  ])
  assert.equal(splitSessionRefText, splitSessionRefs)
})

check('splitSessionRefs 多引用、实体转义 ] 与相邻文本', () => {
  const input = '[#A&#93;B](#abc-123)[#UUID 会话](#11111111-2222-3333-4444-555555555555)尾'
  assert.deepEqual(splitSessionRefs(input), [
    { type: 'ref', sessionId: 'abc-123', title: 'A]B' },
    { type: 'ref', sessionId: '11111111-2222-3333-4444-555555555555', title: 'UUID 会话' },
    { type: 'text', text: '尾' },
  ])
  // 标题含 `[` 与 `\` 组合（实体化后可解析）
  const tricky = formatSessionRef({ id: 'abc-123', title: '含[左括号 含\\]标题' })
  assert.deepEqual(splitSessionRefs(tricky), [
    { type: 'ref', sessionId: 'abc-123', title: '含[左括号 含\\]标题' },
  ])
})

check('splitSessionRefs 非引用形式保持原文', () => {
  for (const input of [
    '[#周报计划](https://example.com)',
    '[#周报计划](#)',
    '[#周报计划](#has space)',
    '[#周报计划](abc-123)',
    '[#未闭合',
    '[#标题\n跨行](#abc-123)',
    '普通文本 # 没有引用',
    '[#标题](#abc-123',
  ]) {
    const segments = splitSessionRefs(input)
    assert.equal(segments.length, 1, `应保持原文: ${input}`)
    assert.deepEqual(segments[0], { type: 'text', text: input })
  }
  assert.deepEqual(splitSessionRefs(''), [])
})

check('splitSessionRefs 未知 id 仍产出 ref 段（由渲染层回退文本）', () => {
  assert.deepEqual(splitSessionRefs('看 [#旧会话](#gone-1)'), [
    { type: 'text', text: '看 ' },
    { type: 'ref', sessionId: 'gone-1', title: '旧会话' },
  ])
})

// ---------------------------------------------------------------------------
// 5. toMdAst 节点替换
// ---------------------------------------------------------------------------
const collect = (node, predicate, out = []) => {
  if (!node || typeof node !== 'object') {
    return out
  }
  if (predicate(node)) {
    out.push(node)
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      collect(child, predicate, out)
    }
  }
  return out
}
const inspect = (root) => {
  const links = []
  const inline = []
  const walk = (node) => {
    if (!node || typeof node !== 'object') {
      return
    }
    if (node.type === 'link') {
      links.push(node.url)
    }
    if (
      node.type === 'sessionRef' ||
      node.type === 'sessionRefMissing' ||
      node.type === 'citation'
    ) {
      inline.push(node)
    }
    if (Array.isArray(node.children)) {
      node.children.forEach(walk)
    }
  }
  walk(root)
  return { links, inline }
}
const withResolve = (id) => resolve(id)

check('toMdAst 命中→sessionRef 节点（段落/列表/标题内）', () => {
  const md =
    '请参考 [#周报计划](#abc-123) 的结论。\n\n- 列表项 [#UUID 会话](#11111111-2222-3333-4444-555555555555)\n\n## 标题 [#下划线会话](#s_1)'
  const ast = toMdAst(md, {
    sources: undefined,
    disableLink: false,
    resolveSessionRef: withResolve,
  })
  const { links, inline } = inspect(ast)
  assert.equal(links.length, 0, '引用链接不应保留为 link')
  assert.equal(inline.length, 3)
  assert.deepEqual(
    inline.map((n) => ({ type: n.type, sessionId: n.sessionId, title: n.title })),
    [
      { type: 'sessionRef', sessionId: 'abc-123', title: '周报计划' },
      { type: 'sessionRef', sessionId: '11111111-2222-3333-4444-555555555555', title: 'UUID 会话' },
      { type: 'sessionRef', sessionId: 's_1', title: '下划线会话' },
    ]
  )
  assert.ok(
    inline.every((n) => n.position?.start?.offset !== undefined),
    '保留 position'
  )
})

check('toMdAst 未命中→sessionRefMissing 纯文本（无 link）', () => {
  const ast = toMdAst('看 [#已删除](#gone-9)', {
    sources: undefined,
    disableLink: false,
    resolveSessionRef: withResolve,
  })
  const { links, inline } = inspect(ast)
  assert.equal(links.length, 0, '未命中不应留下死链')
  assert.equal(inline.length, 1)
  assert.equal(inline[0].type, 'sessionRefMissing')
  assert.equal(inline[0].text, '已删除')
})

check('toMdAst 未传 resolver 保持旧行为（仍为 link）', () => {
  const ast = toMdAst('看 [#周报计划](#abc-123)', { sources: undefined, disableLink: false })
  const { links, inline } = inspect(ast)
  assert.deepEqual(links, ['#abc-123'])
  assert.equal(inline.length, 0)
})

check('toMdAst disableLink + resolver 仍产出芯片；无 resolver 时退文本', () => {
  const ast = toMdAst('看 [#周报计划](#abc-123)', {
    sources: undefined,
    disableLink: true,
    resolveSessionRef: withResolve,
  })
  assert.equal(inspect(ast).inline[0]?.type, 'sessionRef')
  const ast2 = toMdAst('看 [#周报计划](#abc-123)', { sources: undefined, disableLink: true })
  assert.deepEqual(inspect(ast2), { links: [], inline: [] })
  const texts = collect(ast2, (n) => n.type === 'text').map((n) => n.value)
  assert.ok(texts.includes('#周报计划'), 'disableLink 回退为可见文本')
})

check('toMdAst 嵌套/强调内文本：链接文本含实体转义与强调', () => {
  // resolver 返回空标题时回退到引用自身标题，验证子树纯文本（mdast 已解码实体与强调）
  // 注：手段里实体后直接接 `]**强调**` 是 micromark 已知边界（label 结尾实体 + 强调），
  // formatSessionRef 生成的标题不含未转义强调，不受影响；用空格分隔验证组合。
  const echo = (id) => ({ id, title: '' })
  const ast = toMdAst('A [#周报&#93; **计划**](#abc-123) B', {
    sources: undefined,
    disableLink: false,
    resolveSessionRef: echo,
  })
  const { inline } = inspect(ast)
  assert.equal(inline.length, 1)
  assert.equal(inline[0].type, 'sessionRef')
  assert.equal(inline[0].title, '周报] 计划')
  const ast2 = toMdAst('A [#周报**计划**](#abc-123) B', {
    sources: undefined,
    disableLink: false,
    resolveSessionRef: withResolve,
  })
  assert.equal(inspect(ast2).inline[0]?.title, '周报计划')
  // formatSessionRef 产出可被 toMdAst 解析为引用芯片（含 `[` / `\]` / 强调 / 反引号）
  for (const title of ['含[左括号', '含\\]标题', '**粗体**', '`code`', 'A]B']) {
    const md = formatSessionRef({ id: 'abc-123', title })
    const ast3 = toMdAst(md, {
      sources: undefined,
      disableLink: false,
      resolveSessionRef: (id) => ({ id, title: '' }),
    })
    const { inline: in3, links: l3 } = inspect(ast3)
    assert.equal(l3.length, 0, `标题 ${JSON.stringify(title)} 不残留普通 link: ${md}`)
    assert.equal(in3.length, 1, `标题 ${JSON.stringify(title)} 解析为引用节点: ${md}`)
    assert.equal(in3[0].title, title, `标题 ${JSON.stringify(title)} 往返还原: ${JSON.stringify(in3[0].title)}`)
  }
})

check('toMdAst 普通 #heading 锚点与外部链接不受影响', () => {
  const ast = toMdAst('见 [章节](#heading) 与 [外链](https://example.com)', {
    sources: undefined,
    disableLink: false,
    resolveSessionRef: withResolve,
  })
  assert.deepEqual(inspect(ast).links, ['#heading', 'https://example.com'])
  assert.equal(inspect(ast).inline.length, 0)
})

check('toMdAst 代码块/行内代码/HTML 内不替换', () => {
  const md =
    '`[#周报计划](#abc-123)`\n\n```\n[#周报计划](#abc-123)\n```\n\n<div>\n[#周报计划](#abc-123)\n</div>'
  const ast = toMdAst(md, {
    sources: undefined,
    disableLink: false,
    resolveSessionRef: withResolve,
  })
  const { inline, links } = inspect(ast)
  assert.equal(inline.length, 0)
  assert.equal(links.length, 0)
})

check('toMdAst citation 不回归（与引用共存）', () => {
  const sources = [
    {
      url: 'https://a.example',
      title: 'A',
      siteName: 'a',
      publishedAt: null,
      snippet: null,
      siteIcon: null,
      index: 1,
    },
  ]
  const ast = toMdAst('结论 [#周报计划](#abc-123) 来源[citation:1][citation:9]', {
    sources,
    disableLink: false,
    resolveSessionRef: withResolve,
  })
  const { inline } = inspect(ast)
  assert.deepEqual(
    inline.map((n) => n.type),
    ['sessionRef', 'citation']
  )
  assert.equal(inline[0].sessionId, 'abc-123')
  assert.equal(inline[1].source.index, 1)
  // 无来源的 citation 仍被去掉
  const text = JSON.stringify(ast)
  assert.ok(!text.includes('citation:9'))
})

check('toMdAst 引用链接带 title 属性与空标题', () => {
  const ast = toMdAst('[#周报计划](#abc-123 "tooltip")', {
    sources: undefined,
    disableLink: false,
    resolveSessionRef: withResolve,
  })
  assert.equal(inspect(ast).inline[0]?.title, '周报计划')
  const ast2 = toMdAst('[#](#abc-123)', {
    sources: undefined,
    disableLink: false,
    resolveSessionRef: withResolve,
  })
  // 文本为 #，title 为空 → resolver 命中，标题回退当前会话标题
  assert.equal(inspect(ast2).inline[0]?.title, '周报计划')
})

check('toMdAst 链接文本非 # 开头（如 [#T](url) 被拆? 或 [周报计划](#abc-123)）走普通链接', () => {
  const ast = toMdAst('[周报计划](#abc-123)', {
    sources: undefined,
    disableLink: false,
    resolveSessionRef: withResolve,
  })
  assert.deepEqual(inspect(ast).links, ['#abc-123'])
  assert.equal(inspect(ast).inline.length, 0)
})

check('toMdAst reference-style 链接不产生引用节点（维持 raw 文本）', () => {
  const ast = toMdAst('[#周报计划][r]\n\n[r]: #abc-123', {
    sources: undefined,
    disableLink: false,
    resolveSessionRef: withResolve,
  })
  assert.equal(inspect(ast).links.length, 0)
  assert.equal(inspect(ast).inline.length, 0)
})

// ---------------------------------------------------------------------------
// 6. 源码静态断言
// ---------------------------------------------------------------------------
const read = (file) => readFileSync(path.join(root, file), 'utf8')
check('源码静态断言：渲染链路与调用点接线', () => {
  const chip = read('src/components/markdown/SessionRefChip.tsx')
  assert.match(chip, /IconMessageOutline16/)
  assert.match(chip, /selectSession\(/)
  assert.match(chip, /data-testid="session-ref-chip"/)
  assert.match(chip, /data-session-id=\{sessionId\}/)
  assert.match(chip, /role="link"/)
  assert.match(chip, /event\.preventDefault\(\)/)
  assert.match(chip, /event\.key === 'Enter'/)
  assert.match(chip, /event\.key === ' '/)

  const renderer = read('src/components/markdown/MarkdownAstRenderer.tsx')
  assert.match(renderer, /case 'sessionRef':/)
  assert.match(renderer, /case 'sessionRefMissing':/)

  const md = read('src/components/markdown/Markdown.tsx')
  assert.match(md, /resolveSessionRef/)
  assert.match(md, /sessionList/)

  const parseSrc = read('src/services/markdown/parse.ts')
  assert.match(parseSrc, /sessionRef: SessionRefNode/)
  assert.match(parseSrc, /sessionRefMissing: SessionRefMissingNode/)

  const assistant = read('src/components/messages/AssistantMessage.tsx')
  assert.match(assistant, /useChatStore\(\(state\) => state\.sessions\)/)
  assert.ok(
    (assistant.match(/sessionList=\{sessionList\}/g) ?? []).length >= 2,
    'AssistantMessage 全部 Markdown 传 sessionList'
  )

  const reply = read('src/components/messages/ReplyArea.tsx')
  assert.match(reply, /sessionList=\{sessionList\}/)
  assert.ok(
    (reply.match(/sessionList=\{sessionList\}/g) ?? []).length >= 2,
    'ReplyArea 思考与正文均传 sessionList'
  )

  const user = read('src/components/messages/UserMessage.tsx')
  assert.match(user, /splitSessionRefs\(message\.content\)/)
  assert.match(user, /<SessionRefChip/)
  assert.match(user, /useChatStore\(\(state\) => state\.sessions\)/)
  // 复制仍用原始 content；编辑仍编辑原始内容
  assert.match(user, /<CopyButton text=\{message\.content\}/)
  assert.match(user, /setDraft\(message\.content\)/)
})

console.log(`\nALL PASS (${passed} checks)`)

// ---------------------------------------------------------------------------
// 7. Chrome 渲染段（可选：本机 Chrome 存在时运行；离线 harness + 内存 idb/db mock）
// ---------------------------------------------------------------------------
const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
if (!existsSync(chromePath)) {
  console.log('SKIP Chrome 段: Chrome 不存在')
  process.exit(0)
}

const harnessDir = path.join(root, 'tmp', 'session-ref-harness')
const shotDir = '/private/tmp/session-ref-shots'
rmSync(harnessDir, { recursive: true, force: true })
mkdirSync(harnessDir, { recursive: true })
mkdirSync(shotDir, { recursive: true })

const buildHarness = () => {
  const entry = path.join(root, 'scripts', '__session-ref-probe-harness.tsx')
  execFileSync(
    path.join(root, 'node_modules', '.bin', 'rspack'),
    ['build', '-c', path.join(root, 'scripts', 'session-ref-probe.config.cjs')],
    {
      cwd: root,
      stdio: 'pipe',
      env: {
        ...process.env,
        SESSION_REF_PROBE_ROOT: root,
        SESSION_REF_PROBE_OUT: harnessDir,
        SESSION_REF_PROBE_ENTRY: entry,
      },
    }
  )
}
buildHarness()

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
}
const PORT = 9473
const server = createServer((req, res) => {
  const pathname = decodeURIComponent(new URL(req.url, `http://127.0.0.1:${PORT}`).pathname)
  const file = pathname === '/' ? 'index.html' : pathname.slice(1)
  const abs = path.join(harnessDir, file)
  if (!abs.startsWith(harnessDir) || !existsSync(abs)) {
    res.writeHead(404)
    res.end('not found')
    return
  }
  res.writeHead(200, { 'content-type': MIME[path.extname(abs)] ?? 'application/octet-stream' })
  res.end(readFileSync(abs))
})
await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve))

const CDP_PORT = 9474
const profileDir = path.join(root, 'tmp', 'session-ref-chrome-profile')
rmSync(profileDir, { recursive: true, force: true })
const chrome = spawn(
  chromePath,
  [
    '--headless=new',
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--window-size=1440,900',
    'about:blank',
  ],
  { stdio: 'ignore' }
)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let chromeExited = false
const killChrome = () => {
  if (!chromeExited) {
    chromeExited = true
    try {
      chrome.kill('SIGKILL')
    } catch {}
  }
}
const cleanup = async () => {
  killChrome()
  await sleep(300)
  try {
    rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  } catch {}
}
process.on('exit', () => {
  killChrome()
  try {
    rmSync(profileDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  } catch {}
})
process.on('SIGINT', () => {
  killChrome()
  process.exit(130)
})

let ws = null
let cdpId = 0
const pending = new Map()
const pageErrors = []
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = ++cdpId
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })
const evaluate = async (expression, awaitPromise = true) => {
  const result = await send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true })
  if (result.exceptionDetails) {
    throw new Error(
      `evaluate failed: ${JSON.stringify(result.exceptionDetails.exception?.description ?? result.exceptionDetails)}`
    )
  }
  return result.result?.value
}
const waitFor = async (expression, timeoutMs = 15_000, label = expression) => {
  const start = Date.now()
  for (;;) {
    try {
      if (await evaluate(`Boolean(${expression})`)) {
        return
      }
    } catch {}
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitFor timeout: ${label}`)
    }
    await sleep(120)
  }
}
const screenshot = async (name) => {
  const { data } = await send('Page.captureScreenshot', { format: 'png' })
  const file = path.join(shotDir, name)
  writeFileSync(file, Buffer.from(data, 'base64'))
  return file
}

let wsUrl = null
for (let i = 0; i < 80; i += 1) {
  await sleep(150)
  try {
    const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json()
    const page = list.find((item) => item.type === 'page')
    if (page?.webSocketDebuggerUrl) {
      wsUrl = page.webSocketDebuggerUrl
      break
    }
  } catch {}
}
assert.ok(wsUrl, 'Chrome CDP 不可用')
ws = new WebSocket(wsUrl)
await new Promise((resolve, reject) => {
  ws.onopen = resolve
  ws.onerror = reject
})
ws.onmessage = (event) => {
  let msg
  try {
    msg = JSON.parse(event.data)
  } catch {
    return
  }
  if (msg.id && pending.has(msg.id)) {
    const entry = pending.get(msg.id)
    pending.delete(msg.id)
    if (msg.error) {
      entry.reject(new Error(JSON.stringify(msg.error)))
    } else {
      entry.resolve(msg.result)
    }
    return
  }
  if (msg.method === 'Runtime.exceptionThrown') {
    const text =
      msg.params?.exceptionDetails?.exception?.description ?? msg.params?.exceptionDetails?.text
    if (text) {
      pageErrors.push(String(text))
    }
  }
  if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
    const text = (msg.params.args ?? []).map((arg) => arg.value ?? arg.description ?? '').join(' ')
    if (text) {
      pageErrors.push(text)
    }
  }
}

const CONTRAST_EXPR = `(() => {
  const parse = (value) => {
    const m = value.match(/rgba?\\(([^)]+)\\)/)
    if (!m) return null
    const parts = m[1].split(/[,\\s/]+/).filter(Boolean).map(Number)
    return { r: parts[0], g: parts[1], b: parts[2], a: parts[3] ?? 1 }
  }
  const blend = (fg, bg) => ({
    r: fg.r * fg.a + bg.r * (1 - fg.a),
    g: fg.g * fg.a + bg.g * (1 - fg.a),
    b: fg.b * fg.a + bg.b * (1 - fg.a),
    a: 1,
  })
  const lum = ({ r, g, b }) => {
    const c = [r, g, b].map((v) => {
      const s = v / 255
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
  }
  const ratio = (a, b) => {
    const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x)
    return (hi + 0.05) / (lo + 0.05)
  }
  // 从 body 到目标元素逐层叠加背景色（含 alpha），得到目标实际可见背景
  const effectiveBg = (el) => {
    const chain = []
    for (let node = el; node && node !== document.documentElement; node = node.parentElement) chain.push(node)
    chain.push(document.body)
    let bg = { r: 255, g: 255, b: 255, a: 1 }
    for (const node of chain.reverse()) {
      const raw = parse(getComputedStyle(node).backgroundColor)
      if (raw && raw.a > 0) {
        bg = blend(raw, bg)
      }
    }
    return bg
  }
  const measure = (root) => {
    const chip = document.querySelector('[data-testid="' + root + '"] [data-testid="session-ref-chip"]')
    if (!chip) return null
    const icon = chip.querySelector('.session-ref-chip-icon svg')
    const title = chip.querySelector('.session-ref-chip-title')
    const bg = effectiveBg(chip)
    const textColor = parse(getComputedStyle(title).color)
    const iconColor = parse(getComputedStyle(chip.querySelector('.session-ref-chip-icon')).color)
    return {
      textRatio: Number(ratio(textColor, bg).toFixed(2)),
      iconRatio: Number(ratio(iconColor, bg).toFixed(2)),
      hasSvg: !!icon,
      svgSize: icon ? icon.getBoundingClientRect().width : 0,
      display: getComputedStyle(chip).display,
      bg,
    }
  }
  return {
    assistant: measure('probe-assistant'),
    user: measure('probe-user'),
    bodyBg: effectiveBg(document.body),
  }
})()`

const ASSERTS_EXPR = `(() => {
  const result = {}
  const assistant = document.querySelector('[data-testid="probe-assistant"]')
  const user = document.querySelector('[data-testid="probe-user"]')
  const chips = (root) => [...root.querySelectorAll('[data-testid="session-ref-chip"]')]
  const missing = (root) => [...root.querySelectorAll('.session-ref-missing')]
  result.assistantChips = chips(assistant).map((el) => ({
    id: el.dataset.sessionId,
    text: el.textContent.trim(),
    role: el.getAttribute('role'),
    tag: el.tagName,
    svg: !!el.querySelector('svg'),
    iconPath: el.querySelector('svg') ? el.querySelector('svg').innerHTML.length : 0,
    fill: el.querySelector('svg path')?.getAttribute('stroke') ?? null,
  }))
  result.userChips = chips(user).map((el) => ({
    id: el.dataset.sessionId,
    text: el.textContent.trim(),
    svg: !!el.querySelector('svg'),
  }))
  result.missing = [...missing(assistant), ...missing(user)].map((el) => ({
    text: el.textContent.trim(),
    tag: el.tagName,
  }))
  result.anchorsWithHash = [...document.querySelectorAll('a[href^="#"]')].map((a) => a.getAttribute('href'))
  result.userBubbleText = user.querySelector('p, div').textContent
  result.userBubbleWhiteSpace = getComputedStyle(user.querySelector('[class*="bubble"]')).whiteSpace
  // 长标题截断
  const longChip = chips(user).find((el) => el.dataset.sessionId === 'long-1')
  result.longChip = longChip
    ? {
        width: Math.round(longChip.getBoundingClientRect().width),
        titleScrollWidth: longChip.querySelector('.session-ref-chip-title').scrollWidth,
        titleClientWidth: longChip.querySelector('.session-ref-chip-title').clientWidth,
      }
    : null
  return result
})()`

const run = async () => {
  await send('Page.enable')
  await send('Runtime.enable')
  await send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  })
  await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` })
  await waitFor(
    `document.querySelector('[data-testid="probe-assistant"]')`,
    20_000,
    'harness mounted'
  )
  await waitFor(
    `document.querySelectorAll('[data-testid="session-ref-chip"]').length >= 5`,
    10_000,
    'chips rendered'
  )

  const dom = await evaluate(ASSERTS_EXPR)
  console.log('DOM:', JSON.stringify(dom, null, 2))
  assert.equal(dom.assistantChips.length, 3, '助手正文 2 + 思考 1 个芯片')
  // DOM 顺序：思考块（ReplyArea）先于正文
  assert.deepEqual(
    dom.assistantChips.map((c) => c.id),
    ['target-1', 'abc-123', 'target-1']
  )
  const answerChips = dom.assistantChips.slice(1)
  assert.deepEqual(
    answerChips.map((c) => c.id),
    ['abc-123', 'target-1']
  )
  assert.equal(answerChips[0].tag, 'BUTTON')
  assert.equal(answerChips[0].role, 'link')
  assert.ok(
    dom.assistantChips.every((c) => c.svg),
    '芯片含 svg'
  )
  assert.equal(answerChips[0].text, '周报计划')
  assert.equal(answerChips[0].fill, 'currentColor', '图标单色 currentColor')
  assert.equal(dom.assistantChips[0].text, '目标会话', '思考内引用也渲染芯片')
  assert.equal(dom.userChips.length, 2, '用户气泡 2 个芯片')
  assert.deepEqual(
    dom.userChips.map((c) => c.id),
    ['abc-123', 'long-1']
  )
  assert.equal(dom.userChips[0].text, '周报计划')
  assert.equal(dom.userChips[0].svg, true)
  assert.deepEqual(dom.missing.map((m) => m.text).sort(), ['已删除会话', '无此会话'].sort())
  assert.ok(
    dom.missing.every((m) => m.tag === 'SPAN'),
    '未知会话回退纯文本 span'
  )
  assert.deepEqual(dom.anchorsWithHash, [], '不应留下 #锚点死链')
  assert.equal(dom.userBubbleWhiteSpace, 'pre-wrap', '气泡保留 pre-wrap')
  assert.ok(
    dom.userBubbleText.includes('第一行') && dom.userBubbleText.includes('第二行'),
    '用户文本换行保留'
  )
  assert.ok(dom.longChip && dom.longChip.width <= 262, `长标题芯片限宽: ${dom.longChip?.width}`)
  assert.ok(dom.longChip.titleScrollWidth > dom.longChip.titleClientWidth, '长标题省略截断')
  console.log('PASS Chrome DOM 渲染断言')

  // 对比度（亮色/暗色）
  const light = await evaluate(`(async () => {
    globalThis.__SESSION_REF_PROBE__.setTheme('light')
    await new Promise((r) => setTimeout(r, 120))
    return (${CONTRAST_EXPR})
  })()`)
  const lightBg = await evaluate(`getComputedStyle(document.body).backgroundColor`)
  await screenshot('assistant-light-user-light.png')
  const dark = await evaluate(`(async () => {
    globalThis.__SESSION_REF_PROBE__.setTheme('dark')
    await new Promise((r) => setTimeout(r, 120))
    return (${CONTRAST_EXPR})
  })()`)
  const darkBg = await evaluate(`getComputedStyle(document.body).backgroundColor`)
  await screenshot('assistant-dark-user-dark.png')
  console.log(
    'CONTRAST light:',
    JSON.stringify(light),
    lightBg,
    'dark:',
    JSON.stringify(dark),
    darkBg
  )
  assert.ok(lightBg !== darkBg, '亮/暗主题背景不同')
  for (const [themeName, info, theme] of [
    ['亮色', light, 'light'],
    ['暗色', dark, 'dark'],
  ]) {
    assert.ok(theme, 'theme label')
    for (const scope of ['assistant', 'user']) {
      const m = info[scope]
      assert.ok(m, `${themeName}/${scope} 芯片存在`)
      assert.ok(m.hasSvg && m.svgSize === 16, `${themeName}/${scope} 图标 16px`)
      assert.equal(m.display, 'inline-flex', `${themeName}/${scope} 内联 flex`)
      assert.ok(m.textRatio >= 4.5, `${themeName}/${scope} 文字对比度 ${m.textRatio}`)
      assert.ok(m.iconRatio >= 4.5, `${themeName}/${scope} 图标对比度 ${m.iconRatio}`)
    }
  }
  console.log('PASS Chrome 亮/暗对比度与样式断言（助手/用户气泡）')

  // 点击芯片跳转（助手芯片 + 用户气泡芯片 + 键盘 Enter/Space）
  const clickChip = async (scope, id) => {
    const ok = await evaluate(`(() => {
      const el = document.querySelector('[data-testid="${scope}"] [data-testid="session-ref-chip"][data-session-id="${id}"]')
      if (!el) return false
      el.click()
      return true
    })()`)
    assert.ok(ok, `点击 ${scope}/${id}`)
    await sleep(80)
    const active = await evaluate(
      `document.querySelector('[data-testid="probe-active-id"]').textContent`
    )
    assert.equal(active, id, `${scope} 点击后 activeId=${id}`)
  }
  await clickChip('probe-assistant', 'abc-123')
  await clickChip('probe-user', 'long-1')
  await clickChip('probe-assistant', 'target-1')
  // 键盘：Enter 与 Space 都触发 selectSession（合成 keydown；阻止默认后浏览器 click 不应重复）
  await evaluate(`(() => {
    const el = document.querySelector('[data-testid="probe-assistant"] [data-testid="session-ref-chip"][data-session-id="target-1"]')
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  })()`)
  await sleep(80)
  assert.equal(
    await evaluate(`document.querySelector('[data-testid="probe-active-id"]').textContent`),
    'target-1'
  )
  // 切到 abc-123 后 Space 激活 target-1
  await clickChip('probe-assistant', 'abc-123')
  await evaluate(`(() => {
    const el = document.querySelector('[data-testid="probe-assistant"] [data-testid="session-ref-chip"][data-session-id="target-1"]')
    el.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }))
  })()`)
  await sleep(80)
  assert.equal(
    await evaluate(`document.querySelector('[data-testid="probe-active-id"]').textContent`),
    'target-1'
  )
  // Tab 聚焦 + Enter（真实键盘事件）
  await evaluate(
    `document.querySelector('[data-testid="probe-assistant"] [data-testid="session-ref-chip"][data-session-id="abc-123"]').focus()`
  )
  await send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 13,
  })
  await send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 13,
  })
  await sleep(120)
  assert.equal(
    await evaluate(`document.querySelector('[data-testid="probe-active-id"]').textContent`),
    'abc-123',
    '真实 Enter 键触发跳转'
  )
  console.log('PASS Chrome 点击/键盘跳转断言')

  // 缺失引用不可点击（span 无 role=link/无 button）
  const missingInfo = await evaluate(`(() => {
    const el = document.querySelector('[data-testid="probe-assistant"] .session-ref-missing')
    return { tag: el.tagName, role: el.getAttribute('role'), clickable: el.tagName === 'BUTTON' || el.tagName === 'A' }
  })()`)
  assert.equal(missingInfo.clickable, false, '未知引用不可点击')
  console.log('PASS Chrome 未知会话回退断言')

  // 畸形数字实体（&#99999999; / &#1114112; / &#0;）的用户消息：渲染不得抛异常/白屏，且芯片/文本可见（P1 回归）
  const badEntity = await evaluate(`(() => {
    const root = document.querySelector('[data-testid="probe-user-bad-entity"]');
    if (!root) return { mounted: false };
    const chips = [...root.querySelectorAll('[data-testid="session-ref-chip"]')].map((el) => ({ id: el.dataset.sessionId, text: el.textContent.trim() }));
    const missing = [...root.querySelectorAll('.session-ref-missing')].map((el) => el.textContent.trim());
    return { mounted: true, chips, missing, text: root.textContent ?? '', bodyLen: document.body.textContent.length };
  })()`)
  assert.equal(badEntity.mounted, true, '含非法实体的用户消息正常挂载（未白屏）')
  assert.deepEqual(
    badEntity.chips.map((c) => c.id),
    ['abc-123', 'target-1'],
    '非法实体保留字面文本但引用本身仍渲染芯片'
  )
  // 命中会话的芯片文案以当前会话标题为准（resolver 优先）
  assert.equal(badEntity.chips[0].text, '周报计划', '命中引用芯片显示当前会话标题')
  assert.ok(badEntity.missing.includes('c&#0;d'), '含 &#0; 的未知引用回退纯文本并保留字面')
  assert.ok(badEntity.bodyLen > 50, '页面未白屏')
  console.log('PASS Chrome 畸形数字实体不崩溃（P1 白屏回归）')

  // 探针 harness 只 seed 摘要不 seed 消息块，selectSession 触发的 ensureSessionLoaded 会报“missing from local storage”；
  // 该日志属于 harness 数据缺失，不算页面错误（真实应用会话均有本地记录）。
  const fatal = pageErrors.filter(
    (text) =>
      !/Failed to load resource|NetworkError|ECONNREFUSED|not found|is missing from local storage/i.test(
        text
      )
  )
  assert.deepEqual(fatal, [], `页面错误: ${fatal.join('\n')}`)
  console.log('PASS Chrome 无页面错误')
  console.log(`截图目录: ${shotDir}`)
}

try {
  await run()
} finally {
  await cleanup()
  await new Promise((resolve) => server.close(resolve))
  await sleep(150)
  rmSync(harnessDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
console.log(`\nALL PASS (${passed} Node checks + Chrome 段)`)
