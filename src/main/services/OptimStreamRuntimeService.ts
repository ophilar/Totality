import { getDatabase } from '../database/getDatabase'
import { getCredentialEncryptionService } from './CredentialEncryptionService'
import { SETTING_KEYS } from '../../shared/settingKeys'
import { configureOptimStreamDataDirectory } from './transcoding/OptimStreamDataDirectory.mjs'
import { legacyRuntimeConflict, runtimeChildEnvironment, validateOptimStreamRuntimeBinding, type OptimStreamRuntimeBinding } from './transcoding/OptimStreamRuntimeBinding.mjs'

type State = { mode:'unconfigured'|'invalid'|'conflict'; error:string } | {mode:'legacy'; entry:string} | {mode:'configured'; binding:Readonly<OptimStreamRuntimeBinding>}
let state:State={mode:'unconfigured',error:'OptimStream is required; configure it in Settings > Services'}
export function optimStreamRuntimeStatus():State { return state }
export async function initializeOptimStreamRuntime():Promise<void> {
  configureOptimStreamDataDirectory(undefined)
  const raw=getDatabase().getRawSetting(SETTING_KEYS.optimstream_runtime_binding)
  if(raw===null){
    const entry=process.env.OPTIMSTREAM_EXECUTABLE
    state=entry?{mode:'legacy',entry}:{mode:'unconfigured',error:'OptimStream is required; configure it in Settings > Services'}
    return
  }
  try {
    if(!raw.startsWith('ENC:')) throw new Error('Runtime configuration requires explicit desktop confirmation')
    const binding=await validateOptimStreamRuntimeBinding(JSON.parse(await getCredentialEncryptionService().decrypt(raw)))
    if(legacyRuntimeConflict(binding,process.env)){
      state={mode:'conflict',error:'Stored OptimStream configuration conflicts with the legacy launcher; launch Totality directly'}
      return
    }
    configureOptimStreamDataDirectory(binding.dataDirectory)
    state={mode:'configured',binding}
  } catch(error){state={mode:'invalid',error:error instanceof Error?error.message:String(error)}}
}
/** Dedicated desktop confirmation handler only. Active jobs retain their startup binding. */
export async function saveConfirmedOptimStreamRuntime(input:unknown):Promise<void>{
  const binding=await validateOptimStreamRuntimeBinding(input)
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
