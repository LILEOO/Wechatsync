import { defineConfig } from 'tsup'

export default defineConfig([
  // Main entry (CLI with shebang)
  {
    entry: ['src/index.ts'],
    format: ['esm'],
    platform: 'node',
    target: 'node18',
    noExternal: ['@wechatsync/core'],
    outDir: 'dist',
    clean: true,
    sourcemap: true,
    dts: true,
    banner: {
      js: '#!/usr/bin/env node',
    },
  },
  // Library exports (no shebang)
  {
    entry: ['src/exports.ts'],
    format: ['esm'],
    platform: 'node',
    target: 'node18',
    noExternal: ['@wechatsync/core'],
    outDir: 'dist',
    sourcemap: true,
    dts: true,
  },
])
