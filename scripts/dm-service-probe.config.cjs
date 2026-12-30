/**
 * rspack config for scripts/dm-service-probe.mjs (Node bundle):
 * - swaps `idb` with scripts/__idb-mock.ts (in-memory, multi-client aware);
 * - swaps `./db.js` with scripts/__hostchat-db-mock.ts only when requested via env flag?
 *   Keep chat db mock too (chat store imported transitively by dm/service? no — dynamic only).
 */
const path = require('node:path')
const { createRequire } = require('node:module')

const root = process.env.DM_PROBE_ROOT
const outDir = process.env.DM_PROBE_OUT
const entry = process.env.DM_PROBE_ENTRY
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
    new NormalModuleReplacementPlugin(/^idb$/, (resource) => {
      resource.request = mockIdb
    }),
  ],
}
