export const productionMinify = {
  compress: {
    dropDebugger: true,
    treeshake: { manualPureFunctions: ['console.log', 'console.debug', 'console.info'] }
  },
  mangle: true
}
