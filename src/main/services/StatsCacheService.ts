import { IPC_CHANNELS } from '../../shared/ipcChannels'
import { BrowserWindow } from 'electron'
import { safeSend } from '@main/ipc/utils/safeSend'

export class StatsCacheService {
  private generation = 0
  private seriesStats: unknown = null
  private collectionStats: unknown = null
  private musicCompleteness: Map<string, unknown> = new Map()

  async getSeriesStats<T>(fetchFn: () => Promise<T>): Promise<T> {
    if (this.seriesStats !== null) {
      return this.seriesStats as T
    }
    const generation = this.generation
    const data = await fetchFn()
    if (generation === this.generation) this.seriesStats = data
    return data
  }

  async getCollectionStats<T>(fetchFn: () => Promise<T>): Promise<T> {
    if (this.collectionStats !== null) {
      return this.collectionStats as T
    }
    const generation = this.generation
    const data = await fetchFn()
    if (generation === this.generation) this.collectionStats = data
    return data
  }

  async getMusicCompleteness<T>(key: string, fetchFn: () => Promise<T>): Promise<T> {
    if (this.musicCompleteness.has(key)) {
      return this.musicCompleteness.get(key) as T
    }
    const generation = this.generation
    const data = await fetchFn()
    if (generation === this.generation) this.musicCompleteness.set(key, data)
    return data
  }

  invalidate(): void {
    this.generation++
    this.seriesStats = null
    this.collectionStats = null
    this.musicCompleteness.clear()

    // Notify all open UI windows reactively via library:updated
    for (const win of BrowserWindow.getAllWindows()) {
      safeSend(win, IPC_CHANNELS.libraryUpdated, { type: 'stats-cache-invalidated' })
    }
  }
}

let instance: StatsCacheService | null = null
export function getStatsCacheService(): StatsCacheService {
  return instance ??= new StatsCacheService()
}
