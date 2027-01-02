import { IPC_CHANNELS } from '../../shared/ipcChannels'
import { getMovieCollectionService } from '../services/MovieCollectionService'
import { getWindowFromEvent } from './utils/safeSend'
import { emitLibraryUpdated } from './utils/libraryEvents'
import { createProgressUpdater } from './utils/progressUpdater'
import { validateInput, CompletenessFilterSchema, OptionalSourceIdSchema, PositiveIntSchema, NonEmptyStringSchema } from '../validation/schemas'
import { getTaskQueueService } from '../services/TaskQueueService'
import { createIpcHandler, createIpcHandlerWithEvent } from './utils/createHandler'

export function registerCollectionHandlers() {
  const service = getMovieCollectionService()

  // Analyze all movies for collection completeness
  // @param sourceId Optional source ID to scope analysis
  // @param libraryId Optional library ID to scope analysis
  createIpcHandlerWithEvent(IPC_CHANNELS.collectionsAnalyzeAll, async (event, sourceId?: unknown, libraryId?: unknown) => {
    const validSourceId = sourceId !== undefined ? validateInput(NonEmptyStringSchema, sourceId, 'collections:analyzeAll.sourceId') : undefined
    const validLibraryId = libraryId !== undefined ? validateInput(NonEmptyStringSchema, libraryId, 'collections:analyzeAll.libraryId') : undefined

    // Guard: prevent concurrent analysis for the same source/library
    if (getTaskQueueService().hasActiveTask('collection-completeness', validSourceId, validLibraryId)) {
      throw new Error('A collection analysis is already in progress for this library')
    }

    const win = getWindowFromEvent(event)
    const { onProgress, flush } = createProgressUpdater(win, 'collections:progress', 'media')

    try {
      const result = await service.analyzeAllCollections((progress) => {
        onProgress(progress)
      }, validSourceId, validLibraryId)

      return { success: true, ...result }
    } finally {
      flush()
    }
  })

  // Cancel collections analysis
  createIpcHandler(IPC_CHANNELS.collectionsCancelAnalysis, async () => {
    service.cancel()
    return { success: true }
  })

  // List collection completeness with explicit filter and source scope.
  createIpcHandler(IPC_CHANNELS.collectionsListCompleteness, async (filter: unknown, sourceId?: unknown) => {
    const mode = validateInput(CompletenessFilterSchema, filter, 'collections:listCompleteness.filter')
    const validSourceId = validateInput(OptionalSourceIdSchema, sourceId, 'collections:listCompleteness.sourceId')
    return mode === 'incomplete' ? service.getIncompleteCollections(validSourceId) : service.getCollections(validSourceId)
  })

  // Get collection stats
  createIpcHandler(IPC_CHANNELS.collectionsGetStats, async (sourceId?: unknown) => {
    try {
      const validSourceId = validateInput(OptionalSourceIdSchema, sourceId, 'collections:getStats.sourceId')
      return service.getStats(validSourceId)
    } catch (error) {
      console.error('Error getting collection stats:', error)
      throw error
    }
  })

  // Delete a collection
  createIpcHandler(IPC_CHANNELS.collectionsDelete, async (id: unknown) => {
    const validId = validateInput(PositiveIntSchema, id, 'collections:delete.id')
    const deleted = await service.deleteCollection(validId)
    if (deleted) emitLibraryUpdated({ type: 'media' })
    return deleted
  })

  console.log('Movie collection IPC handlers registered')
}
