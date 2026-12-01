import { IPC_CHANNELS } from '../../shared/ipcChannels'
/**
 * IPC Handlers for Jellyfin-specific operations
 *
 * Handles server discovery, Quick Connect, and other Jellyfin features.
 */

import { getJellyfinDiscoveryService } from '../services/JellyfinDiscoveryService'
import { getEmbyDiscoveryService } from '../services/EmbyDiscoveryService'
import { getSourceManager } from '../services/SourceManager'
import { JellyfinProvider } from '../providers/jellyfin-emby/JellyfinProvider'
import { EmbyProvider } from '../providers/jellyfin-emby/EmbyProvider'
import { getErrorMessage } from './utils'
import {
  validateInput,
  JellyfinApiKeyAuthSchema,
  JellyfinEmbyProviderSchema,
  SafeUrlSchema,
} from '../validation/schemas'
import { createIpcHandler } from './utils/createHandler'


export function registerJellyfinHandlers(): void {
  const jellyfinDiscovery = getJellyfinDiscoveryService()
  const embyDiscovery = getEmbyDiscoveryService()
  const manager = getSourceManager()

  // Shared provider operations. Validate the provider discriminator before dispatch.
  const discovery = { jellyfin: jellyfinDiscovery, emby: embyDiscovery }
  const providers = { jellyfin: JellyfinProvider, emby: EmbyProvider }

  createIpcHandler(IPC_CHANNELS.mediaServerDiscover, async (provider: unknown) => {
    const type = validateInput(JellyfinEmbyProviderSchema, provider, 'mediaServer:discover')
    console.log(`[IPC] Starting ${type} server discovery...`)
    return discovery[type].discoverServers()
  })

  createIpcHandler(IPC_CHANNELS.mediaServerTestUrl, async (provider: unknown, url: unknown) => {
    const type = validateInput(JellyfinEmbyProviderSchema, provider, 'mediaServer:testUrl')
    const validatedUrl = validateInput(SafeUrlSchema, url, 'mediaServer:testUrl')
    return discovery[type].testServerUrl(validatedUrl)
  })

  createIpcHandler(IPC_CHANNELS.mediaServerAuthenticateApiKey, async (provider: unknown, serverUrl: unknown, apiKey: unknown, displayName: unknown) => {
    const type = validateInput(JellyfinEmbyProviderSchema, provider, 'mediaServer:authenticateApiKey')
    try {
      const validated = validateInput(JellyfinApiKeyAuthSchema, { serverUrl, apiKey, displayName }, 'mediaServer:authenticateApiKey')
      const Provider = providers[type]
      const config = {
        sourceType: type,
        displayName: validated.displayName,
        connectionConfig: { serverUrl: validated.serverUrl, apiKey: validated.apiKey },
      }
      const instance = new Provider(config)
      const result = await instance.testConnection()
      if (!result.success) return { success: false, error: result.error || 'Failed to connect with API key' }

      const source = await manager.addSource(config)
      return { success: true, source, serverName: result.serverName }
    } catch (error: unknown) {
      console.error(`Error authenticating with ${type} API key:`, error)
      return { success: false, error: getErrorMessage(error) || 'Authentication failed' }
    }
  })

  // ============================================================================
  // QUICK CONNECT
  // ============================================================================

  /**
   * Check if Quick Connect is enabled for a Jellyfin source
   */
  createIpcHandler(IPC_CHANNELS.jellyfinIsQuickConnectEnabled, async (serverUrl: string) => {
    try {
      // Create a temporary provider to check Quick Connect
      const tempProvider = new JellyfinProvider({
        sourceId: 'temp-qc-check',
        sourceType: 'jellyfin',
        displayName: 'Temp',
        connectionConfig: { serverUrl },
      })

      return await tempProvider.isQuickConnectEnabled()
    } catch (error: unknown) {
      console.error('Error checking Quick Connect:', error)
      return false
    }
  })

  /**
   * Initiate Quick Connect - returns code for user to enter in another client
   */
  createIpcHandler(IPC_CHANNELS.jellyfinInitiateQuickConnect, async (serverUrl: string) => {
    try {
      const tempProvider = new JellyfinProvider({
        sourceId: 'temp-qc-init',
        sourceType: 'jellyfin',
        displayName: 'Temp',
        connectionConfig: { serverUrl },
      })

      return await tempProvider.initiateQuickConnect()
    } catch (error: unknown) {
      console.error('Error initiating Quick Connect:', error)
      throw error
    }
  })

  /**
   * Check Quick Connect status - poll until authenticated
   */
  createIpcHandler(IPC_CHANNELS.jellyfinCheckQuickConnectStatus, async (serverUrl: string, secret: string) => {
    try {
      const tempProvider = new JellyfinProvider({
        sourceId: 'temp-qc-check',
        sourceType: 'jellyfin',
        displayName: 'Temp',
        connectionConfig: { serverUrl },
      })

      return await tempProvider.checkQuickConnectStatus(secret)
    } catch (error: unknown) {
      console.error('Error checking Quick Connect status:', error)
      return { authenticated: false, error: getErrorMessage(error) }
    }
  })

  /**
   * Authenticate with username/password credentials and create source
   */
  createIpcHandler(IPC_CHANNELS.jellyfinAuthenticateCredentials, async (serverUrl: string, username: string, password: string, displayName: string, isEmby: boolean = false) => {
    try {
      const providerType = isEmby ? 'emby' : 'jellyfin'
      const ProviderClass = isEmby ? EmbyProvider : JellyfinProvider
      const provider = new ProviderClass({
        sourceId: undefined, // Will be generated
        sourceType: providerType,
        displayName,
        connectionConfig: { serverUrl },
      })

      // Authenticate to get access token
      const authResult = await provider.authenticate({
        serverUrl,
        username,
        password,
      })

      if (!authResult.success) {
        throw new Error(authResult.error || 'Authentication failed')
      }

      // Add the source with the access token (not password)
      const source = await manager.addSource({
        sourceType: providerType,
        displayName,
        connectionConfig: {
          serverUrl,
          accessToken: authResult.token,
          userId: authResult.userId,
        },
      })

      return {
        success: true,
        source,
        userName: authResult.userName,
      }
    } catch (error: unknown) {
      console.error('Error authenticating with credentials:', error)
      return {
        success: false,
        error: getErrorMessage(error) || 'Authentication failed',
      }
    }
  })

  /**
   * Complete Quick Connect authentication and create source
   */
  createIpcHandler(IPC_CHANNELS.jellyfinCompleteQuickConnect, async (serverUrl: string, secret: string, displayName: string) => {
    try {
      const provider = new JellyfinProvider({
        sourceId: undefined, // Will be generated
        sourceType: 'jellyfin',
        displayName,
        connectionConfig: { serverUrl },
      })

      const authResult = await provider.completeQuickConnect(secret)

      if (!authResult.success) {
        throw new Error(authResult.error || 'Quick Connect failed')
      }

      // Add the source with the access token
      const source = await manager.addSource({
        sourceType: 'jellyfin',
        displayName,
        connectionConfig: {
          serverUrl,
          accessToken: authResult.token,
          userId: authResult.userId,
        },
      })

      return {
        success: true,
        source,
        userName: authResult.userName,
      }
    } catch (error: unknown) {
      console.error('Error completing Quick Connect:', error)
      throw error
    }
  })

  console.log('[IPC] Jellyfin handlers registered')
}
