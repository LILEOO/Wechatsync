import { defineConfig } from 'tsup'

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['cjs'],
  platform: 'node',
  dts: true,
  clean: true,
  shims: true,
  banner: {
    js: '#!/usr/bin/env node',
  },
  // 把 workspace 内部包打包进来，playwright 保持可选外部依赖
  noExternal: ['@wechatsync/core', '@wechatsync/mcp-server', '@wechatsync/studio-engine'],
  external: ['playwright'],
})
