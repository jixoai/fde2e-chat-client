/**
 * 用 parse5 的 AST + sourceCodeLocationInfo 提取内嵌 `<script>` / `<style>` 代码块。
 *
 * - 禁止正则提取；遍历 parse5 树（含 `<template>.content`）；
 * - 代码块内容直接 `html.slice(startOffset, endOffset)`，保留原始 CRLF 与原始偏移，
 *   不使用 parse5 归一化后的文本节点值；
 * - JS：无 type / 空 type / 合法 JS MIME → classic script（block-N.cjs；Biome 把 .cjs 按脚本语义
 *   解析，顶层 await/import/export 非法），type="module" → module（block-N.mjs）；
 *   排除带 src 的外部脚本、JSON/importmap/JSON-LD/其它数据块；
 * - CSS：`<style>` 且 type 为空或 text/css（block-N.css）；跳过非空且非 CSS 的 type 与空内容。
 */
import type { DefaultTreeAdapterTypes } from 'parse5'
import { parseHtml } from './parser.js'
import type { SourceBlock } from './types.js'

type ElementNode = DefaultTreeAdapterTypes.Element
type ChildNode = DefaultTreeAdapterTypes.ChildNode

/** HTML 规范定义的 JavaScript MIME type 集合（essence，不含参数） */
const JS_MIME_TYPES = new Set([
  'application/ecmascript',
  'application/javascript',
  'application/x-ecmascript',
  'application/x-javascript',
  'text/ecmascript',
  'text/javascript',
  'text/javascript1.0',
  'text/javascript1.1',
  'text/javascript1.2',
  'text/javascript1.3',
  'text/javascript1.4',
  'text/javascript1.5',
  'text/jscript',
  'text/livescript',
  'text/x-ecmascript',
  'text/x-javascript',
])

const getAttr = (node: ElementNode, name: string): string | null => {
  for (const attr of node.attrs) {
    if (attr.name === name) {
      return attr.value
    }
  }
  return null
}

const mimeEssence = (value: string): string => {
  const essence = value.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  return essence
}

type BlockCandidate = {
  tagName: 'script' | 'style'
  kind: 'javascript' | 'css'
  module: boolean
  startOffset: number
  endOffset: number
}

const classifyScript = (node: ElementNode, html: string): BlockCandidate | null => {
  // 带 src 的外部脚本：不检查内联内容
  if (getAttr(node, 'src') !== null) {
    return null
  }
  const rawType = getAttr(node, 'type')
  const type = rawType === null ? '' : rawType.trim()
  let module = false
  if (type === '') {
    // 空 type 默认 classic JS
  } else if (type.toLowerCase() === 'module') {
    module = true
  } else if (!JS_MIME_TYPES.has(mimeEssence(type))) {
    // application/json、importmap、application/ld+json、text/plain 等数据块：排除
    return null
  }
  const range = contentRange(node, html)
  if (range === null || html.slice(range.startOffset, range.endOffset).trim() === '') {
    return null
  }
  return {
    tagName: 'script',
    kind: 'javascript',
    module,
    startOffset: range.startOffset,
    endOffset: range.endOffset,
  }
}

const classifyStyle = (node: ElementNode, html: string): BlockCandidate | null => {
  const rawType = getAttr(node, 'type')
  const type = rawType === null ? '' : rawType.trim()
  if (type !== '' && mimeEssence(type) !== 'text/css') {
    return null
  }
  const range = contentRange(node, html)
  if (range === null || html.slice(range.startOffset, range.endOffset).trim() === '') {
    return null
  }
  return {
    tagName: 'style',
    kind: 'css',
    module: false,
    startOffset: range.startOffset,
    endOffset: range.endOffset,
  }
}

/**
 * 计算 script/style 原始内容区间（原始 HTML 的 UTF-16 偏移）。
 * startTag.endOffset 之后到 endTag.startOffset 之前；缺结束标签时到文本节点结束（文档末尾）。
 */
const contentRange = (
  node: ElementNode,
  html: string
): { startOffset: number; endOffset: number } | null => {
  const loc = node.sourceCodeLocation
  if (!loc || !('startTag' in loc) || !loc.startTag) {
    return null
  }
  const startOffset = loc.startTag.endOffset
  let endOffset: number
  if ('endTag' in loc && loc.endTag) {
    endOffset = loc.endTag.startOffset
  } else {
    const textNode = node.childNodes[0]
    const textLoc = textNode?.sourceCodeLocation
    endOffset = textLoc ? textLoc.endOffset : html.length
  }
  if (endOffset < startOffset) {
    return null
  }
  return {
    startOffset: Math.min(startOffset, html.length),
    endOffset: Math.min(endOffset, html.length),
  }
}

type WalkableNode =
  | DefaultTreeAdapterTypes.Document
  | DefaultTreeAdapterTypes.DocumentFragment
  | ChildNode

const isElementNode = (node: WalkableNode): node is ElementNode => 'tagName' in node

const walk = (
  node: WalkableNode,
  html: string,
  out: BlockCandidate[],
  visited: Set<WalkableNode>
): void => {
  if (visited.has(node)) {
    return
  }
  visited.add(node)
  if (isElementNode(node)) {
    const tag = node.tagName.toLowerCase()
    if (tag === 'script') {
      const candidate = classifyScript(node, html)
      if (candidate) {
        out.push(candidate)
      }
    } else if (tag === 'style') {
      const candidate = classifyStyle(node, html)
      if (candidate) {
        out.push(candidate)
      }
    }
    if (tag === 'template') {
      // <template> 内容在 content 文档片段中
      const template = node as DefaultTreeAdapterTypes.Template
      if (template.content) {
        walk(template.content, html, out, visited)
      }
    }
  }
  if ('childNodes' in node) {
    for (const child of node.childNodes) {
      walk(child, html, out, visited)
    }
  }
}

/** 提取文档中所有需要 lint 的 JS/CSS 代码块，按文档顺序返回 */
export const extractBlocks = (html: string): SourceBlock[] => {
  const document = parseHtml(html)
  const candidates: BlockCandidate[] = []
  walk(document, html, candidates, new Set())
  candidates.sort((a, b) => a.startOffset - b.startOffset || a.endOffset - b.endOffset)

  return candidates.map((candidate, index) => {
    const id = `block-${index}`
    const filePath =
      candidate.kind === 'css' ? `${id}.css` : candidate.module ? `${id}.mjs` : `${id}.cjs`
    return {
      index,
      id,
      kind: candidate.kind,
      tagName: candidate.tagName,
      module: candidate.module,
      filePath,
      content: html.slice(candidate.startOffset, candidate.endOffset),
      startOffset: candidate.startOffset,
      endOffset: candidate.endOffset,
    }
  })
}
