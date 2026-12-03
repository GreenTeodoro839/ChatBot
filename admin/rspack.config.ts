import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from '@rspack/cli'
import { rspack, type Configuration } from '@rspack/core'

const dev = process.env.NODE_ENV !== 'production'
const targets = ['chrome >= 105', 'edge >= 105', 'safari >= 16', 'firefox >= 110']
const root = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(root, '..')

const cssLoader = {
  loader: 'builtin:lightningcss-loader',
  options: { targets },
}

/** 管理后台自己的构建配置，产物在 dist/admin，和聊天前端完全分开。 */
export const createAdminConfig = (): Configuration => ({
  mode: dev ? 'development' : 'production',
  entry: './admin/main.tsx',
  output: {
    path: path.resolve(repoRoot, 'dist/admin'),
    publicPath: '/admin/',
    filename: 'static/js/[name].[contenthash:8].js',
    chunkFilename: 'static/js/async/[name].[contenthash:8].js',
    cssFilename: 'static/css/[name].[contenthash:8].css',
    cssChunkFilename: 'static/css/async/[name].[contenthash:8].css',
    assetModuleFilename: 'static/media/[name].[contenthash:8][ext]',
    clean: true,
  },
  devtool: dev ? 'cheap-module-source-map' : false,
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
            transform: { react: { runtime: 'automatic', development: dev } },
            externalHelpers: true,
          },
          env: { targets },
        },
        type: 'javascript/auto',
      },
      { test: /\.(woff2?|ttf)$/, type: 'asset/resource' },
    ],
  },
  plugins: [
    new rspack.HtmlRspackPlugin({
      template: './admin/index.html',
      scriptLoading: 'defer',
    }),
  ],
  performance: { hints: false },
  devServer: {
    port: 8091,
    compress: false,
    devMiddleware: { publicPath: '/admin/' },
    proxy: [{ context: ['/admin/api'], target: 'http://127.0.0.1:8790' }],
  },
})

// eslint-disable-next-line import/no-default-export
export default defineConfig(createAdminConfig())
