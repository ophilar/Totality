export function pruneOptimStreamScratch(root?: string, now?: number): Promise<number>
export type OptimStreamScratchOptions = { mode?: 'auto' | 'system'; candidateRoots?: readonly string[]; minimumFreeBytes?: number }
export function selectOptimStreamScratchRoot(options?: OptimStreamScratchOptions): Promise<string>
export function createOptimStreamScratch(options?: OptimStreamScratchOptions): Promise<string>
export function cleanOptimStreamScratch(directory: string): Promise<void>
