/**
 * rspack config for scripts/agent-runtime-probe.mjs (Node bundle):
 * - swaps `idb` with scripts/__idb-mock.ts (in-memory);
 * - swaps chat `./db.js` with scripts/__hostchat-db-mock.ts (in-memory sessions).
 * Reads AGENT_PROBE_ROOT / AGENT_PROBE_OUT / AGENT_PROBE_ENTRY env vars.
 */
const path = require('node:path')
const { createRequire } = require('node:module')

const root = process.env.AGENT_PROBE_ROOT
const outDir = process.env.AGENT_PROBE_OUT
const entry = process.env.AGENT_PROBE_ENTRY
const mockDb = path.join(root, 'scripts', '__hostchat-db-mock.ts').replace(/\\/g, '/')
const mockIdb = path.join(root, 'scripts', '__idb-mock.ts').replace(/\\/g, '/')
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
    parser: { 'css/module': { namedExports: false } },
    generator: { 'css/module': { localIdentName: '[local]-[hash:6]' } },
    rules: [
      {
        test: /\.module\.css$/,
        type: 'css/module',
        use: [{ loader: 'builtin:lightningcss-loader', options: { targets: ['chrome >= 105'] } }],
      },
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
    new NormalModuleReplacementPlugin(/^idb$/, (resource) => {
      resource.request = mockIdb
    }),
    // store.ts / backup.ts 以 './db.js' 引用；只替换该相对请求
    new NormalModuleReplacementPlugin(/^\.\/db\.js$/, (resource) => {
      resource.request = mockDb
    }),
  ],
}
