/**
 * rspack config for scripts/host-chat-probe.mjs (Node bundle; swaps chat/db.ts with in-memory mock).
 * Reads HOST_CHAT_PROBE_ROOT / HOST_CHAT_PROBE_OUT / HOST_CHAT_PROBE_ENTRY env vars.
 */
const path = require('node:path')
const { createRequire } = require('node:module')

const root = process.env.HOST_CHAT_PROBE_ROOT
const outDir = process.env.HOST_CHAT_PROBE_OUT
const entry = process.env.HOST_CHAT_PROBE_ENTRY
const mockDb = path.join(root, 'scripts', '__hostchat-db-mock.ts').replace(/\\/g, '/')
const { NormalModuleReplacementPlugin } = createRequire(path.join(root, 'package.json'))('@rspack/core')

module.exports = {
  mode: 'development',
  target: 'node',
  context: root,
  entry,
  output: {
    path: outDir,
    filename: 'probe.cjs',
    library: { type: 'commonjs2' },
    clean: false,
  },
  resolve: {
    extensions: ['.tsx', '.ts', '.js'],
    extensionAlias: { '.js': ['.ts', '.tsx', '.js'] },
  },
  module: {
    rules: [
      {
        test: /\.(j|t)sx?$/,
        exclude: /[\\/]node_modules[\\/]/,
        loader: 'builtin:swc-loader',
        options: {
          jsc: {
            parser: { syntax: 'typescript' },
            transform: { react: { runtime: 'automatic' } },
            externalHelpers: true,
          },
          env: { targets: ['node >= 18'] },
        },
        type: 'javascript/auto',
      },
      { test: /\.html$/, type: 'asset/source' },
      // lint runtime 的 Biome WASM（动态 import 的 lint/index 会带入 worker -> wasm URL）
      { test: /\.wasm$/, type: 'asset/resource' },
    ],
  },
  plugins: [
    // store.ts / backup.ts 均以 './db.js' 引用；只替换该相对请求（其它模块不受影响）
    new NormalModuleReplacementPlugin(/^\.\/db\.js$/, (resource) => {
      resource.request = mockDb
    }),
  ],
}
