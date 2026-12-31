/**
 * Probe-only kernel chunk 桩：替换 `src/kernel.tsx` 的动态 import 目标，避免 Node 探针打包整棵内核
 * （含 png/woff 资产与浏览器依赖）；kernelLoader 超时/重试语义用 loadModule 注入桩验证。
 */
export const startKernel = async (): Promise<void> => {}
