/** PNG 图片资源由 rspack asset/resource 处理，导入结果为 URL 字符串 */
declare module '*.png' {
  const url: string
  export default url
}
