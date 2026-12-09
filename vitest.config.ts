import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { defineConfig } from 'vitest/config'

// Separate from electron.vite.config.ts: plain node-environment unit tests.
// One temp dir per run, which every test's os.tmpdir() lands in and
// vitest.teardown.ts removes, so test fixtures don't pile up in /tmp.
const runTmp = mkdtempSync(join(tmpdir(), 'blurt-test-'))
process.env.BLURT_TEST_TMP = runTmp

export default defineConfig({
  // Mirrors electron.vite.config.ts, so runtime '@shared/...' imports resolve in tests.
  resolve: {
    alias: {
      '@shared': resolve('src/shared')
    }
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    env: { TMPDIR: runTmp, TMP: runTmp, TEMP: runTmp },
    globalSetup: ['./vitest.teardown.ts']
  }
})
