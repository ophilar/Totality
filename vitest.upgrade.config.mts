import { defineConfig } from 'vitest/config'
import { buildAliases } from './buildAliases.mts'

// Production-driver tests are intentionally separate from the portable Wasm suite.
export default defineConfig({
  resolve: { alias: buildAliases },
  test: {
    environment: 'node',
    include: ['tests/database-upgrade-real.test.ts', 'tests/plex-video-revision-real.test.ts'],
    testTimeout: 30_000,
  },
})
