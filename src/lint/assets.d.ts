/** rspack asset/resource：WASM 作为 URL 资源导入 */
declare module '*.wasm' {
  const url: string
  export default url
}
