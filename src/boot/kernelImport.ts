/**
 * 内核 chunk 动态 import（独立成模块，便于 Node 探针替换为可控桩验证超时/重试；主包只保留动态引用）。
 */
import type { Root } from 'react-dom/client'

export type KernelModule = {
  startKernel: (root: Root) => Promise<void> | void
}

export const importKernelModule = (): Promise<KernelModule> =>
  import(/* webpackChunkName: "kernel" */ '../kernel.js')
