/**
 * parse5 HTML 解析（仅解析，不执行 HTML）。
 */
import { parse, type DefaultTreeAdapterTypes } from 'parse5'

export type ParseDocument = DefaultTreeAdapterTypes.Document
export type ParseNode = DefaultTreeAdapterTypes.Node

export const parseHtml = (html: string): ParseDocument => {
  return parse(html, { sourceCodeLocationInfo: true })
}
