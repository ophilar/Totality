import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import AdmZip from 'adm-zip'

const execFileAsync = promisify(execFile)
const OWNER = 'ophilar'
const REPOSITORY = 'OptimStream'
const API = 'https://api.github.com'
const USER_AGENT = 'Muximality-OptimStream-Runtime'
const RELEASE_RECEIPT = 'optimstream-runtime-receipt.json'
const DISTRIBUTION_RECEIPT = 'optimstream-distribution-receipt.json'
const SUPPORTED_PROTOCOL_VERSION = 2
const MAX_ASSET_BYTES = 256 * 1024 * 1024

export function managedRuntimePlatform(platform = process.platform, arch = process.arch) {
  const supported = new Map([['win32:x64', ['win32', 'x64']]])
  const mapped = supported.get(`${platform}:${arch}`)
  if (!mapped) throw new Error(`Managed OptimStream runtime is unsupported on ${platform}-${arch}`)
  return Object.freeze({ platform: mapped[0], arch: mapped[1], assetName: `optimstream-runtime-${mapped[0]}-${mapped[1]}.zip` })
}

function hash(value) { return createHash('sha256').update(value).digest('hex') }
function isDigest(value) { return typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value) }
function versionValue(value) { return String(value).replace(/^v/i, '') }
function compareVersions(left, right) { return versionValue(left).localeCompare(versionValue(right), undefined, { numeric: true, sensitivity: 'base' }) }
function releaseAssetDigest(asset) {
  if (typeof asset?.digest !== 'string' || !/^sha256:[a-f0-9]{64}$/i.test(asset.digest)) throw new Error('Official release asset has no SHA-256 digest')
  return asset.digest.slice('sha256:'.length).toLowerCase()
}
function ordinaryRelative(value) {
  if (typeof value !== 'string' || !value || value.includes('\0') || value.includes('\\') || value.includes(':') || path.posix.isAbsolute(value)) return false
  for (let index = 0; index < value.length; index++) if (value.charCodeAt(index) < 32) return false
  const parts = value.split('/')
  return parts.every(part => part && part !== '.' && part !== '..' && !/[<>"|?*]|[. ]$/.test(part) && !/^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(part))
}
function receiptFiles(receipt, name) {
  if (!Array.isArray(receipt?.files) || receipt.files.length === 0) throw new Error(`${name} has no file manifest`)
  const result = new Map()
  const identities = new Set()
  for (const item of receipt.files) {
    const identity=typeof item?.path==='string'?item.path.toLocaleLowerCase('en-US'):''
    if (!ordinaryRelative(item?.path) || !isDigest(item?.sha256) || identities.has(identity)) throw new Error(`${name} contains an invalid or duplicate file entry`)
    identities.add(identity)
    result.set(item.path, item.sha256.toLowerCase())
  }
  return result
}
export function validateManagedRuntimeReceipts(runtime, distribution, target = managedRuntimePlatform()) {
  if (runtime?.name !== 'OptimStream' || typeof runtime.version !== 'string' || !/^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(runtime.version) ||
      runtime.protocolVersion !== SUPPORTED_PROTOCOL_VERSION ||
      typeof runtime.commit !== 'string' || !/^[a-f0-9]{8,64}$/i.test(runtime.commit) || typeof runtime.fluxCommonRevision !== 'string' || !runtime.fluxCommonRevision ||
      !isDigest(runtime.packageSha256)) throw new Error('OptimStream runtime receipt identity is invalid')
  if (distribution?.schemaVersion !== 1 || distribution.platform !== target.platform || distribution.arch !== target.arch ||
      !isDigest(distribution.packageSha256) || distribution.packageSha256.toLowerCase() !== runtime.packageSha256.toLowerCase()) throw new Error('OptimStream distribution receipt identity is invalid')
  const node = distribution.node
  if (!node || !Number.isSafeInteger(node.minimumMajor) || node.minimumMajor < 24 ||
      typeof node.version !== 'string' || !/^v?\d+\.\d+\.\d+$/.test(node.version) ||
      Number(versionValue(node.version).split('.')[0])<node.minimumMajor || typeof node.requiredAbi !== 'string' || !/^\d+$/.test(node.requiredAbi)) throw new Error('OptimStream Node receipt requirements are invalid')
  const runtimeFiles = receiptFiles(runtime, 'OptimStream runtime receipt')
  const distributionFiles = receiptFiles(distribution, 'OptimStream distribution receipt')
  if([...distributionFiles.keys()].some(file=>/^(?:node\.exe|ffmpeg(?:\.exe)?|ffprobe(?:\.exe)?|vmafx(?:\.exe)?)$/i.test(path.posix.basename(file))))throw new Error('OptimStream release must not contain Node, FFmpeg, FFprobe, or VMAFx executables')
  for (const [file, digest] of runtimeFiles) if (distributionFiles.get(file) !== digest) throw new Error(`Distribution receipt does not bind runtime file ${file}`)
  const packageDigest=hash(Buffer.from(runtime.files.map(item=>`${item.path}\0${item.sha256.toLowerCase()}\n`).join('')))
  if(packageDigest!==runtime.packageSha256.toLowerCase())throw new Error('OptimStream runtime package digest does not match its ordered file manifest')
  return { runtimeFiles, distributionFiles }
}
async function validateNodeExecutable(nodeExecutable, requirements) {
  if(typeof nodeExecutable!=='string'||!path.isAbsolute(nodeExecutable))throw new Error('Node prerequisite must be an absolute executable path')
  const info=await lstat(nodeExecutable)
  if(!info.isFile()||info.isSymbolicLink()||!/\.exe$/i.test(nodeExecutable))throw new Error('Node prerequisite must be an ordinary native executable file')
  const resolved=path.resolve(nodeExecutable)
  const {stdout}=await execFileAsync(resolved,['-p','JSON.stringify({version:process.version,abi:process.versions.modules})'],{timeout:5000,windowsHide:true})
  const actual=JSON.parse(stdout.trim())
  const major=Number(String(actual.version).replace(/^v/,'').split('.')[0])
  if(!Number.isSafeInteger(major)||major<requirements.minimumMajor||actual.abi!==requirements.requiredAbi)throw new Error(`Node ${requirements.minimumMajor}+ with native ABI ${requirements.requiredAbi} is required; found ${actual.version} / ABI ${actual.abi}`)
  return resolved
}
async function discoverPathNode() {
  try {
    const {stdout}=await execFileAsync('where.exe',['node'],{timeout:3000,windowsHide:true})
    return stdout.split(/\r?\n/).map(value=>value.trim()).find(Boolean)
  } catch(error) {
    if(error?.code==='ENOENT'||error?.code===1)return undefined
    throw error
  }
}
export async function validateManagedOptimStreamNode(installation,nodeExecutable) {
  if(!nodeExecutable)throw new Error(`Node ${installation.distributionReceipt.node.minimumMajor}+ with native ABI ${installation.distributionReceipt.node.requiredAbi} is required`)
  return validateNodeExecutable(nodeExecutable,installation.distributionReceipt.node)
}
async function attachManagedNode(installation) {
  const candidate=await discoverPathNode()
  if(!candidate)return Object.freeze({...installation,nodeError:`Node ${installation.distributionReceipt.node.minimumMajor}+ with native ABI ${installation.distributionReceipt.node.requiredAbi} is not available on PATH`})
  try { return Object.freeze({...installation,nodeExecutable:await validateManagedOptimStreamNode(installation,candidate)}) }
  catch(error) { return Object.freeze({...installation,nodeError:error instanceof Error?error.message:String(error)}) }
}
export async function verifyManagedRuntimeArchiveBytes(archive,expectedDigest,target=managedRuntimePlatform()) {
  if(!Buffer.isBuffer(archive)||!isDigest(expectedDigest)||hash(archive)!==expectedDigest.toLowerCase())throw new Error('OptimStream runtime archive digest does not match official release metadata')
  const root=await mkdtemp(path.join(os.tmpdir(),'totality-optimstream-verify-'))
  try {
    await extractArchive(archive,root)
    const installation=await attachManagedNode(await verifyDirectory(root,target))
    return Object.freeze({version:installation.version,protocolVersion:installation.protocolVersion,commit:installation.commit,
      nodeExecutable:installation.nodeExecutable,nodeError:installation.nodeError,
      runtimeReceipt:installation.runtimeReceipt,distributionReceipt:installation.distributionReceipt})
  } finally { await rm(root,{recursive:true,force:true}) }
}
async function readJsonFile(root, name) {
  const file = path.join(root, name)
  const info = await lstat(file)
  if (!info.isFile() || info.isSymbolicLink()) throw new Error(`${name} must be an ordinary file`)
  return JSON.parse(await readFile(file, 'utf8'))
}
async function verifyDirectory(root, target) {
  const rootInfo = await lstat(root)
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error('Managed OptimStream runtime directory must be an ordinary directory')
  const runtime = await readJsonFile(root, RELEASE_RECEIPT)
  const distribution = await readJsonFile(root, DISTRIBUTION_RECEIPT)
  const { distributionFiles } = validateManagedRuntimeReceipts(runtime, distribution, target)
  const actual = new Set()
  async function visit(directory, prefix = '') {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name
      const absolute = path.join(directory, entry.name)
      if (entry.isSymbolicLink()) throw new Error(`Managed OptimStream package contains a symbolic link: ${relative}`)
      if (entry.isDirectory()) await visit(absolute, relative)
      else if (entry.isFile()) { if (relative !== DISTRIBUTION_RECEIPT) actual.add(relative) }
      else throw new Error(`Managed OptimStream package contains a non-ordinary file: ${relative}`)
    }
  }
  await visit(root)
  if (actual.size !== distributionFiles.size) throw new Error('Managed OptimStream package file coverage does not match its distribution receipt')
  for (const [relative, digest] of distributionFiles) {
    if (!actual.has(relative)) throw new Error(`Managed OptimStream package is missing ${relative}`)
    const bytes = await readFile(path.join(root, ...relative.split('/')))
    if (hash(bytes) !== digest) throw new Error(`Managed OptimStream package digest mismatch: ${relative}`)
  }
  if (!distributionFiles.has('optimstream.mjs')) throw new Error('Managed OptimStream package does not contain optimstream.mjs')
  return Object.freeze({ version: runtime.version, protocolVersion: runtime.protocolVersion, commit: runtime.commit, root, entry: path.join(root, 'optimstream.mjs'), runtimeReceipt: runtime, distributionReceipt: distribution })
}

export async function discoverManagedOptimStream(root, target = managedRuntimePlatform()) {
  try {
    const rootInfo=await lstat(root)
    if(!rootInfo.isDirectory()||rootInfo.isSymbolicLink())throw new Error('Managed OptimStream root must be an ordinary directory')
  } catch(error) { if(error?.code==='ENOENT')return undefined;throw error }
  let names
  try { names = await readdir(root, { withFileTypes: true }) } catch (error) { if (error?.code === 'ENOENT') return undefined; throw error }
  const candidates = []
  const invalid = []
  for (const item of names) {
    if (!item.isDirectory() || item.isSymbolicLink() || !item.name.startsWith('runtime-')) continue
    const candidatePath = path.join(root, item.name)
    try { candidates.push(await verifyDirectory(candidatePath, target)) } catch (error) { invalid.push(`${item.name}: ${error instanceof Error ? error.message : String(error)}`) }
  }
  if(invalid.length&&!candidates.length)throw new Error(`Managed OptimStream installation verification failed: ${invalid.join('; ')}`)
  candidates.sort((a, b) => compareVersions(a.version, b.version))
  const latest=candidates.at(-1)
  if(!latest)return undefined
  const withNode=await attachManagedNode(latest)
  return invalid.length?Object.freeze({...withNode,verificationErrors:Object.freeze(invalid)}):withNode
}

async function fetchJson(url) {
  const response = await fetch(url, { headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': USER_AGENT },signal:AbortSignal.timeout(10000) })
  if (response.status === 404) return undefined
  if (!response.ok) throw new Error(`Official OptimStream release metadata request failed (${response.status})`)
  return response.json()
}
export async function inspectOfficialRelease(target = managedRuntimePlatform()) {
  const release = await fetchJson(`${API}/repos/${OWNER}/${REPOSITORY}/releases/latest`)
  if (!release) return Object.freeze({ available: false, reason: 'No official OptimStream release is published' })
  if (release.draft || release.prerelease || typeof release.tag_name !== 'string' || !/^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(release.tag_name) || typeof release.html_url !== 'string' || !release.html_url.startsWith(`https://github.com/${OWNER}/${REPOSITORY}/releases/tag/`)) throw new Error('Latest OptimStream release metadata is not a trusted stable GitHub release')
  const assets = Array.isArray(release.assets) ? release.assets.filter(asset => asset.name === target.assetName) : []
  if (assets.length !== 1) throw new Error(`Official release must contain exactly one ${target.assetName} asset`)
  const asset = assets[0]
  const digest = releaseAssetDigest(asset)
  if (!Number.isSafeInteger(asset.size) || asset.size < 1 || asset.size > MAX_ASSET_BYTES || typeof asset.url !== 'string' || !asset.url.startsWith(`${API}/repos/${OWNER}/${REPOSITORY}/releases/assets/`)) throw new Error('Official OptimStream release asset metadata is invalid')
  return Object.freeze({ available: true, version: release.tag_name, digest, size: asset.size, assetUrl: asset.url, releaseUrl: release.html_url })
}

async function downloadAsset(release) {
  const response = await fetch(release.assetUrl, { headers: { Accept: 'application/octet-stream', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': USER_AGENT },signal:AbortSignal.timeout(120000) })
  if (!response.ok || !response.body) throw new Error(`Official OptimStream runtime download failed (${response.status})`)
  const chunks = []
  let total = 0
  for await (const chunk of response.body) {
    total += chunk.byteLength
    if (total > MAX_ASSET_BYTES) throw new Error('OptimStream runtime asset exceeds the permitted size')
    chunks.push(Buffer.from(chunk))
  }
  const archive = Buffer.concat(chunks)
  if (total !== release.size || hash(archive) !== release.digest) throw new Error('OptimStream runtime archive digest does not match official GitHub release metadata')
  return archive
}
function validateZipEntry(entry) {
  let raw=entry.entryName
  if(raw.includes('\\')||raw.includes(':')||raw.includes('\0')||path.posix.isAbsolute(raw))throw new Error(`OptimStream runtime archive contains an unsafe path: ${raw}`)
  if(raw.startsWith('./'))raw=raw.slice(2)
  if(!raw&&entry.isDirectory)return undefined
  if(entry.isDirectory&&raw.endsWith('/'))raw=raw.slice(0,-1)
  if(!ordinaryRelative(raw))throw new Error(`OptimStream runtime archive contains an unsafe path: ${entry.entryName}`)
  const attributes = entry.header?.attr ?? 0
  const mode = (attributes >>> 16) & 0xffff
  if ((mode & 0o170000) === 0o120000) throw new Error(`OptimStream runtime archive contains a symbolic link: ${raw}`)
  return raw
}
async function extractArchive(archive, destination) {
  const zip = new AdmZip(archive)
  const entries = zip.getEntries()
  if (entries.length > 10000 || entries.reduce((size, entry) => size + Number(entry.header?.size ?? 0), 0) > MAX_ASSET_BYTES) throw new Error('OptimStream runtime archive exceeds extraction limits')
  const seen = new Set()
  let extractedBytes=0
  for (const entry of entries) {
    const name = validateZipEntry(entry)
    if(name===undefined)continue
    const identity=name.toLocaleLowerCase('en-US')
    if (seen.has(identity)) throw new Error(`OptimStream runtime archive contains a duplicate or case-colliding path: ${name}`)
    seen.add(identity)
    const output = path.resolve(destination, ...name.split('/'))
    if (output !== destination && !output.startsWith(`${destination}${path.sep}`)) throw new Error(`OptimStream runtime archive path escapes its staging directory: ${name}`)
    if (entry.isDirectory) await mkdir(output, { recursive: true })
    else {
      await mkdir(path.dirname(output), { recursive: true })
      const bytes=entry.getData()
      extractedBytes+=bytes.byteLength
      if(extractedBytes>MAX_ASSET_BYTES)throw new Error('OptimStream runtime archive exceeds its actual extraction limit')
      await writeFile(output, bytes, { flag: 'wx', mode: 0o600 })
    }
  }
}

export async function installOfficialOptimStream(root, { target = managedRuntimePlatform(), current = undefined } = {}) {
  const release = await inspectOfficialRelease(target)
  if (!release.available) return release
  if (!assertManagedRuntimeUpgrade(current?.version, release.version)) return Object.freeze({ available: true, installed: true, current, release })
  const archive = await downloadAsset(release)
  await mkdir(root, { recursive: true })
  const rootInfo=await lstat(root)
  if(!rootInfo.isDirectory()||rootInfo.isSymbolicLink())throw new Error('Managed OptimStream root must be an ordinary directory')
  const staging = path.join(root, `.optimstream-stage-${randomUUID()}`)
  let destination
  let stagingCreated=false
  let published = false
  try {
    await mkdir(staging, { recursive: false })
    stagingCreated=true
    await extractArchive(archive, staging)
    const verified = await verifyDirectory(staging, target)
    if (compareVersions(verified.version, release.version) !== 0) throw new Error(`Release tag ${release.version} does not match package version ${verified.version}`)
    destination=path.join(root,`runtime-${versionValue(verified.version)}-${verifiedCommitPrefix(verified.commit)}`)
    try { await lstat(destination); throw new Error(`Managed OptimStream version directory already exists: ${release.version}`) } catch (error) { if (error?.code !== 'ENOENT') throw error }
    await rename(staging, destination)
    published = true
    const installation = await discoverManagedOptimStream(root, target)
    if(!installation||compareVersions(installation.version,release.version)!==0)throw new Error('Published OptimStream runtime is not the verified latest managed installation')
    return Object.freeze({ available: true, installed: true, current: installation, release })
  } catch (error) {
    if(stagingCreated)await rm(staging, { recursive: true, force: true })
    if(published&&destination)await rm(destination,{recursive:true,force:true})
    throw error
  }
}

function verifiedCommitPrefix(commit) {
  if(typeof commit!=='string'||!/^[a-f0-9]{8,64}$/i.test(commit))throw new Error('OptimStream runtime source revision is not a hexadecimal commit')
  return commit.slice(0,8).toLowerCase()
}

export function managedRuntimeRoot(localAppDataPath = process.env.LOCALAPPDATA) {
  managedRuntimePlatform()
  if (typeof localAppDataPath !== 'string' || !path.isAbsolute(localAppDataPath)) throw new Error('Windows Local AppData is unavailable for managed OptimStream installation')
  return path.join(localAppDataPath, 'OptimStream')
}

export function managedRuntimePrerequisites(binding) {
  const missing = []
  if(!binding?.nodeExecutable)missing.push('compatible external Node executable')
  if (!binding?.scorerExecutable || !binding?.scorerBackend) missing.push('VMAFx scorer and backend')
  if (!binding?.dataDirectory) missing.push('existing OptimStream data directory')
  return Object.freeze(missing)
}
export function assertManagedRuntimeUpgrade(currentVersion, releaseVersion) {
  if (!currentVersion) return true
  if (currentVersion && compareVersions(releaseVersion, currentVersion) < 0) throw new Error(`Refusing OptimStream downgrade from ${currentVersion} to ${releaseVersion}`)
  return compareVersions(releaseVersion, currentVersion ?? releaseVersion) > 0
}

export const MANAGED_RUNTIME_RECEIPTS = Object.freeze({ runtime: RELEASE_RECEIPT, distribution: DISTRIBUTION_RECEIPT })
