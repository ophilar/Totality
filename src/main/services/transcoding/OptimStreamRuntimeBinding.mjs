import path from 'node:path'
import { lstat, access } from 'node:fs/promises'
import { constants } from 'node:fs'

const fields = ['entry', 'nodeExecutable', 'ffmpegPath', 'ffprobePath', 'scorerExecutable', 'scorerBackend', 'dataDirectory']
export const OPTIMSTREAM_SCORER_BACKENDS = Object.freeze(['cuda','sycl','hip','metal','cpu'])
const localAbsolute = value => typeof value === 'string' && !value.includes('\0') && path.isAbsolute(value) && !/^[/\\]{2}/.test(value)
async function ordinaryPath(value, label, directory = false) {
  if (!localAbsolute(value)) throw new Error(`${label} must be an absolute local path`)
  const resolved=path.resolve(value)
  const info=await lstat(resolved)
  if (directory ? !info.isDirectory() || resolved===path.parse(resolved).root : !info.isFile())
    throw new Error(`${label} must identify an existing ordinary ${directory?'directory':'file'}`)
  return resolved
}
export async function validateOptimStreamRuntimeBinding(input) {
  if (!input || typeof input!=='object' || Array.isArray(input) || Object.keys(input).length!==fields.length || fields.some(key=>!Object.hasOwn(input,key)))
    throw new Error('Invalid OptimStream runtime configuration')
  const entry=await ordinaryPath(input.entry,'OptimStream entry')
  if (/\.(cmd|bat|ps1|sh)$/i.test(entry)) throw new Error('OptimStream entry cannot be a shell wrapper')
  const script=/\.mjs$/i.test(entry)
  if (!script && process.platform==='win32' && !/\.exe$/i.test(entry)) throw new Error('OptimStream entry must be an executable or .mjs script')
  if (!script && input.nodeExecutable!==null) throw new Error('Node executable is required only for .mjs OptimStream entries')
  const nodeExecutable=script?await ordinaryPath(input.nodeExecutable,'Node executable'):null
  const ffmpegPath=await ordinaryPath(input.ffmpegPath,'FFmpeg')
  const ffprobePath=await ordinaryPath(input.ffprobePath,'FFprobe')
  const scorerExecutable=await ordinaryPath(input.scorerExecutable,'VMAFx scorer')
  for(const executable of [nodeExecutable,ffmpegPath,ffprobePath,scorerExecutable].filter(Boolean)) {
    if(/\.(cmd|bat|ps1|sh|mjs|js)$/i.test(executable) || process.platform==='win32'&&!/\.exe$/i.test(executable))
      throw new Error('Runtime tools must be native executable files')
  }
  if (!OPTIMSTREAM_SCORER_BACKENDS.includes(input.scorerBackend)) throw new Error('Unsupported VMAFx backend')
  for(const executable of [nodeExecutable,ffmpegPath,ffprobePath,scorerExecutable,...(script?[]:[entry])].filter(Boolean)) await access(executable,constants.X_OK)
  await access(entry,constants.R_OK)
  const dataDirectory=await ordinaryPath(input.dataDirectory,'OptimStream data directory',true)
  await ordinaryPath(path.join(dataDirectory,'scratch'),'OptimStream scratch directory',true)
  await access(path.join(dataDirectory,'scratch'),constants.W_OK)
  return Object.freeze({entry,nodeExecutable,ffmpegPath,ffprobePath,scorerExecutable,scorerBackend:input.scorerBackend,dataDirectory})
}
export function runtimeChildEnvironment(binding) {
  return {OPTIMSTREAM_DATA_DIR:binding.dataDirectory,TOTALITY_OPTIMSTREAM_DATA_DIR:binding.dataDirectory,
    OPTIMSTREAM_VMAFX_BACKEND:binding.scorerBackend,OPTIMSTREAM_VMAFX_FFMPEG:binding.scorerExecutable}
}
export function legacyRuntimeConflict(binding,env) {
  const expected={OPTIMSTREAM_EXECUTABLE:binding.entry,...runtimeChildEnvironment(binding)}
  return Object.entries(expected).some(([key,value])=>env[key]!==undefined && env[key]!=='' && env[key]!==value)
}
