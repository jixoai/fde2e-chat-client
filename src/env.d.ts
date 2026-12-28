declare module '*.module.css' {
  const classes: Record<string, string>
  export default classes
}

declare module '*.css' {}

/** 单文件 HTML 预设经 asset/source 导入为字符串 */
declare module '*.html' {
  const html: string
  export default html
}

/** 公开 API 的地址，见 rspack.config.ts 的 createConfig */
declare const __API_ORIGIN__: string

/** Hive 公共 Chat 配置端点（管理员配置的网关模型/提示词，匿名 GET），见 rspack.config.ts */
declare const __CHAT_CONFIG_URL__: string

/** Hive API origin（chat 登录与专属 Key 接口）；空串禁用 Hive 登录，见 rspack.config.ts */
declare const __HIVE_API_ORIGIN__: string

/** Prism 语言包通过副作用注册到全局 Prism */
declare module 'prismjs/components/*' {}

/** KaTeX 化学公式扩展通过副作用注册到 KaTeX */
declare module 'katex/contrib/mhchem' {}
