/**
 * 代码块内容哈希缓存（预留扩展接口的可注入实现；不解析 AST、不做增量合并）。
 *
 * 键 = `${kind}:${module|classic}:${长度}:${fnv1a}${djb2}`；值 = 代码块内局部诊断。
 * 命中时只按当前 block.startOffset 平移坐标，因此前置文本变化但代码块未变时仍可复用。
 */
import type { BlockDiagnostic, LintBlockCache } from './types.js'

const fnv1a = (content: string): number => {
  let hash = 0x811c9dc5
  for (let i = 0; i < content.length; i += 1) {
    hash ^= content.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

const djb2 = (content: string): number => {
  let hash = 5381
  for (let i = 0; i < content.length; i += 1) {
    hash = (Math.imul(hash, 33) + content.charCodeAt(i)) | 0
  }
  return hash >>> 0
}

/** 生成代码块内容哈希缓存键（包含 kind/module/长度，降低碰撞） */
export const hashBlockContent = (
  content: string,
  kind: BlockDiagnostic['source'],
  module: boolean
): string => {
  const a = fnv1a(content).toString(16).padStart(8, '0')
  const b = djb2(content).toString(16).padStart(8, '0')
  return `${kind}:${module ? 'module' : 'classic'}:${content.length}:${a}${b}`
}

export interface MemoryBlockCache extends LintBlockCache {
  size(): number
  clear(): void
}

/** 创建默认内存 LRU 缓存（固定容量，超出淘汰最久未用条目） */
export const createBlockCache = (options: { maxEntries?: number } = {}): MemoryBlockCache => {
  const maxEntries = Math.max(1, Math.trunc(options.maxEntries ?? 256))
  const entries = new Map<string, readonly BlockDiagnostic[]>()

  return {
    get(key) {
      const value = entries.get(key)
      if (value === undefined) {
        return undefined
      }
      // LRU：命中后刷新顺序
      entries.delete(key)
      entries.set(key, value)
      return value
    },
    set(key, value) {
      if (entries.has(key)) {
        entries.delete(key)
      }
      entries.set(key, value)
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next()
        if (oldest.done) {
          break
        }
        entries.delete(oldest.value)
      }
    },
    size() {
      return entries.size
    },
    clear() {
      entries.clear()
    },
  }
}
