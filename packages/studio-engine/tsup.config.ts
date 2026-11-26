import { defineConfig } from 'tsup'

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    'worker-entry': 'src/jobs/worker-entry.ts',
  },
  format: ['esm'],
  platform: 'node',
  noExternal: ['@wechatsync/core'],
  banner: {
    js: "import { createRequire as __studioCreateRequire } from 'node:module'; const require = typeof globalThis.require === 'function' ? globalThis.require : __studioCreateRequire(import.meta.url);",
  },
  dts: true,
  clean: true,
  sourcemap: true,
  splitting: false,
})
