export interface ManagedOptimStreamInstallation { version:string; protocolVersion:number; commit:string; root:string; entry:string; nodeExecutable?:string; nodeError?:string; runtimeReceipt:Record<string,unknown>; distributionReceipt:Record<string,unknown>; verificationErrors?:readonly string[] }
export interface OfficialOptimStreamRelease { available:boolean; reason?:string; version?:string; digest?:string; size?:number; assetUrl?:string; releaseUrl?:string }
export function managedRuntimePlatform(platform?:string,arch?:string):Readonly<{platform:string;arch:string;assetName:string}>
export function discoverManagedOptimStream(root:string,target?:{platform:string;arch:string}):Promise<ManagedOptimStreamInstallation|undefined>
export function inspectOfficialRelease(target?:{platform:string;arch:string}):Promise<OfficialOptimStreamRelease>
export function installOfficialOptimStream(root:string,options?:{target?:{platform:string;arch:string};current?:ManagedOptimStreamInstallation}):Promise<OfficialOptimStreamRelease & {installed?:boolean;current?:ManagedOptimStreamInstallation;release?:OfficialOptimStreamRelease}>
export function managedRuntimeRoot(localAppDataPath?:string):string
export function managedRuntimePrerequisites(binding:Partial<{nodeExecutable:string;scorerExecutable:string;scorerBackend:string;dataDirectory:string}>|undefined):readonly string[]
export function validateManagedRuntimeReceipts(runtime:Record<string,unknown>,distribution:Record<string,unknown>,target?:{platform:string;arch:string}):{runtimeFiles:Map<string,string>;distributionFiles:Map<string,string>}
export function validateManagedOptimStreamNode(installation:ManagedOptimStreamInstallation,nodeExecutable:string):Promise<string>
export function verifyManagedRuntimeArchiveBytes(archive:Buffer,expectedDigest:string,target?:{platform:string;arch:string}):Promise<Pick<ManagedOptimStreamInstallation,'version'|'protocolVersion'|'commit'|'nodeExecutable'|'nodeError'|'runtimeReceipt'|'distributionReceipt'>>
export function assertManagedRuntimeUpgrade(currentVersion:string|undefined,releaseVersion:string):boolean
export const MANAGED_RUNTIME_RECEIPTS:Readonly<{runtime:string;distribution:string}>
