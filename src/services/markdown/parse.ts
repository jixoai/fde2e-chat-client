import type { Node as MdAstNode, Nodes, Parent, RootContent, Root, Text } from 'mdast'
import { findAndReplace } from 'mdast-util-find-and-replace'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { mathFromMarkdown } from 'mdast-util-math'
import { gfm } from 'micromark-extension-gfm'
import { math } from 'micromark-extension-llm-math'
import type { Source } from '../chat/view.js'
import {
  parseSessionRefLink,
  resolveSessionRef as resolveSessionRefResult,
  type SessionRefInfo,
} from './sessionRef.js'

/** 正文里的 [citation:N]，已换成对应来源 */
export interface CitationNode extends MdAstNode {
  type: 'citation'
  source: Source
}

/** 正文里的会话引用 `[#TITLE](#sessionId)`：已解析为可跳转的本地会话 */
export interface SessionRefNode extends MdAstNode {
  type: 'sessionRef'
  sessionId: string
  title: string
}

/** 指向不存在会话的引用：回退为纯标题文本（弱化样式、不跳转） */
export interface SessionRefMissingNode extends MdAstNode {
  type: 'sessionRefMissing'
  text: string
}

declare module 'mdast' {
  interface RootContentMap {
    citation: CitationNode
    sessionRef: SessionRefNode
    sessionRefMissing: SessionRefMissingNode
  }

  interface PhrasingContentMap {
    citation: CitationNode
    sessionRef: SessionRefNode
    sessionRefMissing: SessionRefMissingNode
  }
}

const text = (value: string): Text => ({ type: 'text', value })

/** 提取节点子树的纯文本（用于会话引用链接的可见文本 `#TITLE`） */
const nodeText = (node: Nodes): string => {
  if ('value' in node && (node.type === 'text' || node.type === 'inlineCode')) {
    return node.value
  }
  if (node.type === 'break') {
    return '\n'
  }
  if ('children' in node) {
    return (node as Parent).children.map(nodeText).join('')
  }
  return ''
}

/**
 * 解析正文，并把渲染器不单独处理的节点提前换掉，渲染时无需再读原文：
 * - 传入 sources 时，[citation:N] 换成角标节点，找不到来源的直接去掉
 * - 传入 resolveSessionRef 时，[#TITLE](#sessionId) 链接换成 sessionRef 节点（命中）或
 *   sessionRefMissing 文本节点（未命中，不产生死链）；普通链接与 `#heading` 锚点不受影响
 * - disableLink 时链接只保留文字（会话引用芯片不受影响）
 * - 删除线保留原样的 ~ 定界符，脚注、引用式链接与定义显示原文
 */
export function toMdAst(
  input: string,
  {
    sources,
    disableLink,
    resolveSessionRef,
  }: {
    sources: Source[] | undefined
    disableLink: boolean
    /** 会话 id → 本地会话摘要；返回 null 表示会话不存在（引用回退为纯文本） */
    resolveSessionRef?: (id: string) => SessionRefInfo | null | undefined
  }
): Root {
  const ast = fromMarkdown(input, {
    extensions: [
      // codeIndented 语法导致有前导空格的列表无法正常渲染
      { ...gfm(), disable: { null: ['codeIndented'] } },
      math({ singleDollarTextMath: true }),
    ],
    mdastExtensions: [gfmFromMarkdown(), mathFromMarkdown()],
  })
  if (sources) {
    const sourcesByIndex = new Map(sources.map((source) => [source.index, source]))
    findAndReplace(
      ast,
      [
        /\[citation:(\d+)\]/g,
        (_: string, index: string): CitationNode | '' => {
          const source = sourcesByIndex.get(Number(index))
          return source ? { type: 'citation', source } : ''
        },
      ],
      { ignore: ['linkReference'] }
    )
  }
  const raw = (node: Nodes) => input.slice(node.position?.start.offset, node.position?.end.offset)
  // 先处理子节点，再按需把当前节点换成若干节点
  const simplify = (node: Nodes): Nodes[] => {
    if ('children' in node) {
      ;(node as Parent).children = node.children.flatMap(simplify) as RootContent[]
    }
    switch (node.type) {
      case 'link': {
        if (resolveSessionRef) {
          const ref = parseSessionRefLink(node.url, nodeText(node))
          if (ref) {
            const resolution = resolveSessionRefResult(ref, resolveSessionRef)
            if (resolution.kind === 'chip') {
              return [
                {
                  type: 'sessionRef',
                  sessionId: resolution.id,
                  title: resolution.title,
                  position: node.position,
                },
              ]
            }
            return [{ type: 'sessionRefMissing', text: resolution.text, position: node.position }]
          }
        }
        return disableLink ? node.children : [node]
      }
      case 'delete': {
        // 解析器保证首尾定界符等长
        const delimiter = raw(node).match(/^~+/)?.[0] ?? ''
        return [text(delimiter), ...node.children, text(delimiter)]
      }
      case 'footnoteReference':
      case 'imageReference':
      case 'linkReference':
        return [text(raw(node))]
      case 'footnoteDefinition':
      case 'definition':
        return [{ type: 'paragraph', children: [text(raw(node))] }]
      default:
        return [node]
    }
  }
  simplify(ast)
  return ast
}
