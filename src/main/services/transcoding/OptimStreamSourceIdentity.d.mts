export function optimStreamSourceIdentity(sourcePath: string, fileStat: {
  isFile(): boolean
  dev?: number | bigint
  ino?: number | bigint
  size: number | bigint
  mtimeNs?: number | bigint
  ctimeNs?: number | bigint
}): { sha256: string; bytes: string }
