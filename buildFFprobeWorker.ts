import path from 'node:path'
import type { UserConfig } from 'vite'
import { buildAliases } from './buildAliases'

// Share the real production worker build with its integration tests.
export const ffprobeWorkerEntry = path.resolve(import.meta.dirname, 'src/main/workers/ffprobe-worker.ts')

export function ffprobeWorkerBuild(outDir: string): UserConfig {
  return {
    resolve: { alias: buildAliases },
    build: {
      outDir,
      minify: true,
      lib: {
        entry: ffprobeWorkerEntry,
        formats: ['cjs'],
        fileName: () => 'ffprobe-worker.cjs'
      },
      rolldownOptions: {
        external: ['worker_threads', 'child_process', 'fs', 'node:path'],
        output: {
          minify: {
            compress: {
              dropDebugger: true,
              treeshake: { manualPureFunctions: ['console.log', 'console.debug', 'console.info'] }
            },
            mangle: true
          },
          format: 'cjs',
          entryFileNames: 'ffprobe-worker.cjs'
        }
      }
    }
  }
}
