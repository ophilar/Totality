export interface OptimStreamRuntimeBinding { entry:string; nodeExecutable:string|null; ffmpegPath:string; ffprobePath:string; scorerExecutable:string; scorerBackend:string; dataDirectory:string }
export const OPTIMSTREAM_SCORER_BACKENDS:readonly string[]
export function validateOptimStreamRuntimeBinding(input:unknown):Promise<Readonly<OptimStreamRuntimeBinding>>
export function runtimeChildEnvironment(binding:Readonly<OptimStreamRuntimeBinding>):Record<string,string>
export function legacyRuntimeConflict(binding:Readonly<OptimStreamRuntimeBinding>,env:NodeJS.ProcessEnv):boolean
