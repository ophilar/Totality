import { app } from 'electron'
import { getDatabase } from '@main/database/getDatabase'
import { getLoggingService } from '@main/services/LoggingService'
import { getMediaFileAnalyzer } from '@main/services/MediaFileAnalyzer'
import { EncoderCapabilityService } from './EncoderCapabilityService'
import { createEncoderCapabilitySnapshotStore, ENCODER_CAPABILITY_SNAPSHOT_KEY } from './EncoderCapabilitySnapshotStore'

let acceptanceSoftwareOnly = false

export function configureAcceptanceEncoderPolicy(softwareOnly: boolean): void {
  if (softwareOnly && app.isPackaged) throw new Error('Disposable encoder policy requires an unpackaged application')
  acceptanceSoftwareOnly = softwareOnly
}

export function createAppEncoderCapabilityService(): EncoderCapabilityService {
  const snapshots = () => createEncoderCapabilitySnapshotStore(app.getPath('userData'))
  return new EncoderCapabilityService({
    softwareOnly: acceptanceSoftwareOnly,
    getFFmpegPath: () => getMediaFileAnalyzer().getFFmpegPath(),
    isFFmpegAvailable: () => getMediaFileAnalyzer().isFFmpegAvailable(),
    storage: {
      get: async key => {
        if (key !== ENCODER_CAPABILITY_SNAPSHOT_KEY) return getDatabase().getSetting(key)
        const current = await snapshots().read()
        if (current !== undefined) return current
        const previous = await getDatabase().getSetting(key)
        if (previous) await snapshots().write(previous)
        return previous
      },
      set: async (key, value) => {
        if (key === ENCODER_CAPABILITY_SNAPSHOT_KEY) await snapshots().write(value)
        else await getDatabase().setSetting(key, value)
      },
    },
    log: (level, category, message) => getLoggingService()[level](category, message),
  })
}

let appCapabilityService: EncoderCapabilityService | undefined

export function getEncoderCapabilityService(): EncoderCapabilityService {
  return appCapabilityService ??= createAppEncoderCapabilityService()
}
