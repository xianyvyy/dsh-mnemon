import { defineConfig } from 'vitest/config'
import { fileURLToPath } from 'node:url'

export default defineConfig({
  resolve: {
    alias: {
      '@deepseek-ai/dsh-client-ui-primitives/client': fileURLToPath(new URL('../../node_modules/@deepseek-ai/dsh-client-ui-primitives/src/client/index.ts', import.meta.url)),
      '@deepseek-ai/dsh-client-ui-primitives': fileURLToPath(new URL('../../node_modules/@deepseek-ai/dsh-client-ui-primitives/src/client/index.ts', import.meta.url)),
    },
    dedupe: ['react', 'react-dom'],
  },
  // The independent-package check runs this real filesystem/UI suite beside
  // the 4096-document pressure fixture. Keep a bounded timeout without making
  // host scheduler contention look like a functional failure.
  test: {
    setupFiles: ['../../tests/helpers/react-global.ts'], css: { include: [/presentation\/page\.module\.css$/u] }, testTimeout: 15_000, server: { deps: { inline: ['@deepseek-ai/dsh-client-ui-primitives'] } } },
})

