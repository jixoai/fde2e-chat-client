/**
 * rspack config for scripts/session-ref-probe.mjs Chrome 渲染段（web bundle）：
 * - swaps `idb` / chat `./db.js` with in-memory mocks（store 导入链可离线运行）；
 * - 支持 plain css 与 css modules（组件内 import './markdown.css' 等）。
 * Reads SESSION_REF_PROBE_ROOT / SESSION_REF_PROBE_OUT / SESSION_REF_PROBE_ENTRY env vars.
 */
const path = require('node:path')
const { createRequire } = require('node:module')

const root = process.env.SESSION_REF_PROBE_ROOT
const outDir = process.env.SESSION_REF_PROBE_OUT
const entry = process.env.SESSION_REF_PROBE_ENTRY
const mockDb = path.join(root, 'scripts', '__hostchat-db-mock.ts').replace(/\\/g, '/')
const mockIdb = path.join(root, 'scripts', '__idb-mock.ts').replace(/\\/g, '/')
const { NormalModuleReplacementPlugin, DefinePlugin, HtmlRspackPlugin } = createRequire(
  path.join(root, 'package.json')
)('@rspack/core')
const cssLoader = {
  loader: 'builtin:lightningcss-loader',
  options: { targets: ['chrome >= 105'] },
}

module.exports = {
  mode: 'development',
  target: 'web',
  context: root,
  entry,
  output: {
    path: outDir,
    filename: 'harness.js',
    cssFilename: 'harness.css',
    publicPath: 'auto',
    clean: false,
  },
  experiments: { css: true },
  resolve: {
    extensions: ['.tsx', '.ts', '.js'],
    extensionAlias: { '.js': ['.ts', '.tsx', '.js'] },
  },
  module: {
    parser: { 'css/module': { namedExports: false } },
    generator: { 'css/module': { localIdentName: '[local]-[hash:6]' } },
    rules: [
      { test: /\.module\.css$/, type: 'css/module', use: [cssLoader] },
      { test: /\.css$/, exclude: /\.module\.css$/, type: 'css', use: [cssLoader] },
      {
        test: /\.(j|t)sx?$/,
        exclude: /[\\/]node_modules[\\/]/,
        loader: 'builtin:swc-loader',
        options: {
          jsc: {
            parser: { syntax: 'typescript', tsx: true },
            transform: { react: { runtime: 'automatic' } },
            externalHelpers: true,
          },
          env: { targets: ['chrome >= 105'] },
        },
        type: 'javascript/auto',
      },
      { test: /\.(woff2?|ttf)$/, type: 'asset/resource' },
      { test: /\.(png|webp|svg)$/, type: 'asset/resource' },
      { test: /\.wasm$/, type: 'asset/resource' },
    ],
  },
  plugins: [
    new NormalModuleReplacementPlugin(/^idb$/, (resource) => {
      resource.request = mockIdb
    }),
    new NormalModuleReplacementPlugin(/^\.\/db\.js$/, (resource) => {
      resource.request = mockDb
    }),
    new DefinePlugin({
      __API_ORIGIN__: JSON.stringify('https://api.example.invalid'),
      __CHAT_CONFIG_URL__: JSON.stringify(''),
      __HIVE_API_ORIGIN__: JSON.stringify(''),
      __COMM_ORIGIN__: JSON.stringify(''),
      __USER_HOST_TEMPLATE__: JSON.stringify(''),
    }),
    new HtmlRspackPlugin({ template: path.join(root, 'scripts/__session-ref-probe.html') }),
  ],
}
