import { app } from 'electron'
import path from 'node:path'
import { getDatabase } from '../database/getDatabase'
import { getCredentialEncryptionService } from './CredentialEncryptionService'
import { SETTING_KEYS } from '../../shared/settingKeys'
import { configureOptimStreamDataDirectory } from './transcoding/OptimStreamDataDirectory.mjs'
import { legacyRuntimeConflict, runtimeChildEnvironment, validateOptimStreamRuntimeBinding, type OptimStreamRuntimeBinding } from './transcoding/OptimStreamRuntimeBinding.mjs'
import { discoverManagedOptimStream, installOfficialOptimStream, managedRuntimeRoot, validateManagedOptimStreamNode, type ManagedOptimStreamInstallation } from './OptimStreamManagedRuntime.mjs'

type ReleaseStatus={available:boolean;version?:string;reason?:string}
type State = { mode:'unconfigured'|'invalid'|'conflict'; error:string;release?:ReleaseStatus } | {mode:'legacy'; entry:string;release?:ReleaseStatus} | {mode:'managed-unconfigured';managed:ManagedOptimStreamInstallation;error:string;release?:ReleaseStatus;releaseError?:string} | {mode:'configured'; binding:Readonly<OptimStreamRuntimeBinding>;managed?:ManagedOptimStreamInstallation;release?:ReleaseStatus;releaseError?:string}
let state:State={mode:'unconfigured',error:'OptimStream is required; configure it in Settings > Services'}
let managed:ManagedOptimStreamInstallation|undefined
let managedRoot:string|undefined
let managedDiscoveryError:string|undefined
let releaseCheck:Promise<void>|undefined
let releaseSchedulerStarted=false
const RELEASE_CHECK_INTERVAL_MS=6*60*60*1000
const INITIAL_RELEASE_CHECK_MS=30_000
function underRoot(entry:string,root:string):boolean { const relative=path.relative(root,entry);return relative!==''&&!relative.startsWith(`..${path.sep}`)&&relative!=='..'&&!path.isAbsolute(relative) }
export function optimStreamRuntimeStatus():State { return state }
export async function initializeOptimStreamRuntime():Promise<void> {
  configureOptimStreamDataDirectory(undefined)
  try { const root=managedRuntimeRoot();managedRoot=root;managed=await discoverManagedOptimStream(root);managedDiscoveryError=managed?.verificationErrors?.join('; ') }
  catch(error){managed=undefined;managedDiscoveryError=error instanceof Error?error.message:String(error)}
  const raw=getDatabase().getRawSetting(SETTING_KEYS.optimstream_runtime_binding)
  if(raw===null){
    const entry=process.env.OPTIMSTREAM_EXECUTABLE
    state=entry?{mode:'legacy',entry}:managed?{mode:'managed-unconfigured',managed,error:`OptimStream ${managed.version} is installed. ${managed.nodeError??'Node is ready.'} Select a VMAFx scorer and existing data directory to enable optimization.`,releaseError:managedDiscoveryError}:{mode:'unconfigured',error:managedDiscoveryError ? 'OptimStream is required; install or repair it in Settings > Services. '+managedDiscoveryError : 'OptimStream is required; install it in Settings > Services'}
    scheduleReleaseCheck()
    return
  }
  try {
    if(!raw.startsWith('ENC:')) throw new Error('Runtime configuration requires explicit desktop confirmation')
    const saved=JSON.parse(await getCredentialEncryptionService().decrypt(raw)) as OptimStreamRuntimeBinding
    if(managedRoot&&underRoot(saved.entry,managedRoot)){
      if(!managed)throw new Error(`The configured managed OptimStream runtime could not be verified: ${managedDiscoveryError??'no valid installation was discovered'}`)
      saved.entry=managed.entry
      saved.nodeExecutable=await validateManagedOptimStreamNode(managed,saved.nodeExecutable??'')
    }
    const binding=await validateOptimStreamRuntimeBinding(saved)
    if(legacyRuntimeConflict(binding,process.env)){
      state={mode:'conflict',error:'Stored OptimStream configuration conflicts with the legacy launcher; launch Muximality directly'}
      return
    }
    configureOptimStreamDataDirectory(binding.dataDirectory)
    state={mode:'configured',binding,managed,releaseError:managedDiscoveryError}
  } catch(error){state={mode:'invalid',error:error instanceof Error?error.message:String(error)}}
  scheduleReleaseCheck()
}
/** Dedicated desktop confirmation handler only. Active jobs retain their startup binding. */
export async function saveConfirmedOptimStreamRuntime(input:unknown):Promise<void>{
  const binding=await validateOptimStreamRuntimeBinding(input)
  if(managedRoot&&underRoot(binding.entry,managedRoot)){
    if(!managed)throw new Error(`Managed OptimStream runtime could not be verified: ${managedDiscoveryError??'no valid installation was discovered'}`)
    await validateManagedOptimStreamNode(managed,binding.nodeExecutable??'')
  }
  const encrypted=await getCredentialEncryptionService().encrypt(JSON.stringify(binding))
  await getDatabase().setSetting(SETTING_KEYS.optimstream_runtime_binding,encrypted)
}
export function activeOptimStreamBinding():Readonly<OptimStreamRuntimeBinding>|undefined {
  return state.mode==='configured'?state.binding:undefined
}
export function availableOptimStreamEntry():string|undefined {
  return state.mode==='configured'?state.binding.entry:state.mode==='legacy'?state.entry:undefined
}
export function requireOptimStreamEntry():string {
  const entry=availableOptimStreamEntry()
  if(!entry) throw new Error('error' in state?state.error:'OptimStream is required; configure it in Settings > Services')
  return entry
}
export function optimStreamProcessOptions(){
  const binding=activeOptimStreamBinding()
  return binding?{runtimeBinding:{entry:binding.entry,nodeExecutable:binding.nodeExecutable,ffmpegPath:binding.ffmpegPath,ffprobePath:binding.ffprobePath,childEnv:runtimeChildEnvironment(binding)}}:{}
}

function scheduleReleaseCheck():void {
  if(!app.isPackaged||releaseSchedulerStarted)return
  releaseSchedulerStarted=true
  const check=()=>{void automaticallyCheckAndInstall().catch(error=>console.error('[OptimStreamRuntime] Managed release check failed:',error instanceof Error?error.message:String(error)))}
  setTimeout(check,INITIAL_RELEASE_CHECK_MS).unref()
  setInterval(check,RELEASE_CHECK_INTERVAL_MS).unref()
}
async function automaticallyCheckAndInstall():Promise<void> {
  try { if(getDatabase().getRawSetting(SETTING_KEYS.auto_update_enabled)==='false')return }
  catch(error) {
    const releaseError=`Could not read automatic update preference: ${error instanceof Error?error.message:String(error)}`
    if(state.mode==='managed-unconfigured'||state.mode==='configured')state={...state,releaseError}
    throw error
  }
  await checkAndInstallManagedOptimStream()
}
async function checkAndInstallManagedOptimStream():Promise<void> {
  if(releaseCheck)return releaseCheck
  releaseCheck=(async()=>{
    try {
      const root=managedRoot??managedRuntimeRoot();managedRoot=root
      const result=await installOfficialOptimStream(root,{current:managed})
      if(result.installed&&result.current)managed=result.current
      if(state.mode==='managed-unconfigured'&&managed)state={...state,managed,release:result.release,releaseError:managed.verificationErrors?.join('; ')}
      else if(state.mode==='unconfigured'&&managed)state={mode:'managed-unconfigured',managed,error:`OptimStream ${managed.version} is installed. Select a VMAFx scorer and existing data directory to enable optimization.`,release:result.release}
      else if(state.mode==='unconfigured')state={...state,release:result}
      else if(state.mode==='configured')state={...state,managed,release:result.release,releaseError:managed?.verificationErrors?.join('; ')}
    } catch(error) {
      const releaseError=error instanceof Error?error.message:String(error)
      if(state.mode==='managed-unconfigured'||state.mode==='configured')state={...state,releaseError}
      else if(state.mode==='unconfigured')state={...state,error:releaseError}
      throw error
    }
  })().finally(()=>{releaseCheck=undefined})
  return releaseCheck
}
export async function installOrUpdateManagedOptimStream():Promise<State> {
  await checkAndInstallManagedOptimStream()
  return state
}
export function managedOptimStreamConfigurationSeed():Pick<OptimStreamRuntimeBinding,'entry'>&{nodeExecutable?:string}|undefined {
  return managed?{entry:managed.entry,nodeExecutable:managed.nodeExecutable}:undefined
}
