
/**
 * EmbyDiscoveryService
 *
 * Handles automatic discovery of Emby servers on the local network
 * using UDP broadcast on port 7359.
 *
 * Protocol: Send "who is EmbyServer?" to broadcast address,
 * servers respond with JSON containing address, ID, and name.
 */

import { discoverMediaServers, testMediaServerUrl, type DiscoveredMediaServer, type MediaServerConnectionResult } from './MediaServerDiscovery'

export type DiscoveredEmbyServer = DiscoveredMediaServer

const DISCOVERY_MESSAGE = 'who is EmbyServer?'

export class EmbyDiscoveryService {
  /**
   * Discover Emby servers on the local network using UDP broadcast
   */
  async discoverServers(): Promise<DiscoveredEmbyServer[]> {
    return discoverMediaServers(DISCOVERY_MESSAGE, 'Emby')
  }

  /**
   * Test if a specific server URL is reachable and get its info
   */
  async testServerUrl(url: string): Promise<MediaServerConnectionResult> {
    return testMediaServerUrl(url, '/emby/System/Info/Public')
  }
}

// Singleton
let instance: EmbyDiscoveryService | null = null

export function getEmbyDiscoveryService(): EmbyDiscoveryService {
  if (!instance) {
    instance = new EmbyDiscoveryService()
  }
  return instance
}
