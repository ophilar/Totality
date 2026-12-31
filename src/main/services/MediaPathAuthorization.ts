
import path from 'node:path'
import { lstatSync, realpathSync } from 'node:fs'
import { PathUtils } from './utils/PathUtils'
import type { DatabaseServiceInterface } from '../database/DatabaseInterface'
import type { MediaItem } from '../types/database'

type MediaSourceLookup = Pick<DatabaseServiceInterface, 'getMediaItem' | 'getMediaSource'>
type TargetedScanLookup = Pick<DatabaseServiceInterface, 'getMediaItemByPath' | 'getMediaSource'>

export interface MediaSourcePathContext {
  source_type?: string
  connection_config?: string
}

export class MediaPathAuthorization {
  private readonly roots: string[]

  constructor(roots: string[]) {
    this.roots = roots
      .filter((root): root is string => typeof root === 'string' && root.trim().length > 0)
      .map(root => PathUtils.sanitizeAbsolutePath(root))
  }

  isAuthorized(filePath: string): boolean {
    if (this.roots.length === 0 || !filePath) return false
    return this.roots.some(root => PathUtils.isWithinRoot(filePath, root))
  }

  assertAuthorized(filePath: string): true {
    if (this.roots.length === 0) {
      throw new Error('No registered library roots are available')
    }
    if (!filePath) {
      throw new Error('Media item has no local source path')
    }
    const sanitized = PathUtils.sanitizeAbsolutePath(filePath)
    const authorized = this.roots.some(root => PathUtils.isWithinRoot(sanitized, root))
    if (!authorized) {
      throw new Error('Media file is outside registered library roots')
    }
    return true
  }

  /** Presence of the field selects an exclusive scope; invalid data is not a folder source. */
  static singleLocalFile(config: object): string | undefined {
    if (!Object.hasOwn(config, 'singleFilePath')) return undefined
    const { singleFilePath, folderPath, mediaType, customLibraries } = config as Record<string, unknown>
    if (typeof singleFilePath !== 'string' || !path.isAbsolute(singleFilePath) ||
        typeof folderPath !== 'string' || !path.isAbsolute(folderPath) ||
        (mediaType !== 'movies' && mediaType !== 'tvshows') || customLibraries !== undefined) {
      throw new Error('Invalid exclusive local video file source')
    }
    const file = PathUtils.sanitizeAbsolutePath(singleFilePath)
    if (path.relative(path.dirname(file), PathUtils.sanitizeAbsolutePath(folderPath)) !== '') {
      throw new Error('Single-file source folder must be the selected file parent')
    }
    return file
  }

  static matchesSingleLocalFile(filePath: string, selected: string): boolean {
    return path.isAbsolute(filePath) && path.relative(selected, PathUtils.sanitizeAbsolutePath(filePath)) === ''
  }

  static assertSingleLocalFileScopeUnchanged(previousConfig: Record<string, unknown>, nextConfig: Record<string, unknown>): void {
    const previous = this.singleLocalFile(previousConfig)
    const next = this.singleLocalFile(nextConfig)
    if ((previous !== undefined || next !== undefined) &&
        (previous === undefined || next === undefined || !this.matchesSingleLocalFile(next, previous) ||
         previousConfig.mediaType !== nextConfig.mediaType)) {
      throw new Error('Exclusive source identity cannot change; register a new source explicitly')
    }
  }

  static canonicalSelectedLocalFile(filePath: string): string {
    if (!path.isAbsolute(filePath) || !lstatSync(filePath).isFile()) throw new Error('Select an ordinary local video file')
    return realpathSync.native(PathUtils.sanitizeAbsolutePath(filePath))
  }

  static assertSingleLocalFile(filePath: string, selected: string): true {
    if (!this.matchesSingleLocalFile(filePath, selected) ||
        !this.matchesSingleLocalFile(this.canonicalSelectedLocalFile(filePath), selected)) {
      throw new Error('Media file is outside the exclusive registered file scope')
    }
    return true
  }

  private static parseSourceConfig(source: MediaSourcePathContext): Record<string, unknown> {
    if (!source || !source.connection_config) return {}
    let config: Record<string, unknown>
    try {
      config = JSON.parse(source.connection_config) as Record<string, unknown>
    } catch (err) {
      throw new Error(`Malformed connection configuration: ${err instanceof Error ? err.message : String(err)}`)
    }

    if (!config || typeof config !== 'object') {
      throw new Error('Malformed connection configuration: expected JSON object')
    }

    return config
  }

  static extractRootsFromSource(source: MediaSourcePathContext): string[] {
    if (!source) return []
    const config = this.parseSourceConfig(source)
    const selected = source.source_type === 'local' ? this.singleLocalFile(config) : undefined
    return selected !== undefined ? [selected] : this.extractFolderRoots(config)
  }

  private static extractFolderRoots(config: Record<string, unknown>): string[] {
    const roots: string[] = []
    if (typeof config.folderPath === 'string' && config.folderPath.trim().length > 0) {
      roots.push(config.folderPath.trim())
    }
    if (typeof config.rootPath === 'string' && config.rootPath.trim().length > 0) {
      roots.push(config.rootPath.trim())
    }
    if (typeof config.databasePath === 'string' && config.databasePath.trim().length > 0) {
      roots.push(path.dirname(config.databasePath.trim()))
    }
    if (Array.isArray(config.paths)) {
      for (const p of config.paths) {
        if (typeof p === 'string' && p.trim().length > 0) {
          roots.push(p.trim())
        }
      }
    }
    if (Array.isArray(config.plexLibraryPaths)) {
      for (const p of config.plexLibraryPaths) {
        if (typeof p === 'string' && p.trim().length > 0) {
          roots.push(p.trim())
        }
      }
    }
    if (Array.isArray(config.customLibraries)) {
      for (const lib of config.customLibraries) {
        if (lib && typeof lib === 'object' && typeof (lib as { path?: unknown }).path === 'string' && (lib as { path: string }).path.trim().length > 0) {
          roots.push((lib as { path: string }).path.trim())
        }
      }
    }
    if (Array.isArray(config.libraries)) {
      for (const lib of config.libraries) {
        if (lib && typeof lib === 'object' && typeof (lib as { path?: unknown }).path === 'string' && (lib as { path: string }).path.trim().length > 0) {
          roots.push((lib as { path: string }).path.trim())
        }
      }
    }
    return roots
  }

  /** A missing targeted-scan library ID is not a provider-type default. A
   * retained, scoped item (including an edition path) identifies its library;
   * a lone configured library is authoritative only within registered roots. */
  static async resolveTargetedLibraryId(
    db: TargetedScanLookup, sourceId: string, filePath: string,
    configuredLibraries: readonly { id: string; type: string }[],
  ): Promise<string> {
    const ids = new Set(configuredLibraries.map(library => library.id))
    if (ids.size !== configuredLibraries.length) throw new Error('Configured library identities are ambiguous')
    const owners = configuredLibraries.filter(library =>
      library.type !== 'music' && db.getMediaItemByPath(filePath, { sourceId, libraryId: library.id }) !== null)
    if (owners.length === 1) return owners[0].id
    if (owners.length > 1 || configuredLibraries.length !== 1) {
      throw new Error('Cannot uniquely resolve the targeted file library; select its registered library')
    }
    const source = await db.getMediaSource(sourceId)
    if (!source) throw new Error('Media source was not found')
    // Only a simple local source's one library owns its entire configured
    // folder. A mixed/custom or remote source's root can include other scopes.
    const config = this.parseSourceConfig(source)
    if (source.source_type !== 'local' || typeof config.mediaType !== 'string' ||
        !['movies', 'tvshows', 'music'].includes(config.mediaType) ||
        (config.customLibraries !== undefined && (!Array.isArray(config.customLibraries) || config.customLibraries.length > 0))) {
      throw new Error('Cannot uniquely resolve the targeted file library; select its registered library')
    }
    this.assertMediaAuthorized({ file_path: filePath }, source)
    return configuredLibraries[0].id
  }

  /** Resolve the registered item and its owning source before any path authorization. */
  static async resolveMediaSource(db: MediaSourceLookup, mediaItemId: number) {
    const item = db.getMediaItem(mediaItemId)
    if (!item?.file_path || !item.source_id) throw new Error('Media item has no local source path')
    const source = await db.getMediaSource(item.source_id)
    if (!source) throw new Error('Media source was not found')
    return { item, source }
  }

  static async resolveAuthorizedMediaItem(db: MediaSourceLookup, mediaItemId: number): Promise<MediaItem> {
    const { item, source } = await this.resolveMediaSource(db, mediaItemId)
    this.assertMediaAuthorized(item, source)
    return item
  }

  static assertMediaAuthorized(item: { file_path?: string | null }, source: MediaSourcePathContext): true {
    if (!item?.file_path) {
      throw new Error('Media item has no local source path')
    }
    const config = this.parseSourceConfig(source)
    const selected = source.source_type === 'local' ? this.singleLocalFile(config) : undefined
    if (selected !== undefined) return this.assertSingleLocalFile(item.file_path, selected)
    const roots = this.extractFolderRoots(config)
    if (roots.length === 0) {
      throw new Error('No registered library roots are available for source authorization')
    }
    new MediaPathAuthorization(roots).assertAuthorized(item.file_path)
    return true
  }
}
