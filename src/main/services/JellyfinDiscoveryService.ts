
/**
 * JellyfinDiscoveryService
 *
 * Handles automatic discovery of Jellyfin servers on the local network
 * using UDP broadcast on port 7359.
 *
 * Protocol: Send "Who is JellyfinServer?" to broadcast address,
 * servers respond with JSON containing address, ID, and name.
 */

import { discoverMediaServers, testMediaServerUrl, type DiscoveredMediaServer, type MediaServerConnectionResult } from './MediaServerDiscovery'

export type DiscoveredServer = DiscoveredMediaServer

const DISCOVERY_MESSAGE = 'Who is JellyfinServer?'

export class JellyfinDiscoveryService {
  /**
   * Discover Jellyfin servers on the local network using UDP broadcast
   */
  async discoverServers(): Promise<DiscoveredServer[]> {
    return discoverMediaServers(DISCOVERY_MESSAGE, 'Jellyfin')
  }

  /**
   * Test if a specific server URL is reachable and get its info
   */
  async testServerUrl(url: string): Promise<MediaServerConnectionResult> {
    return testMediaServerUrl(url, '/System/Info/Public')
  }
}

// Singleton
let instance: JellyfinDiscoveryService | null = null

export function getJellyfinDiscoveryService(): JellyfinDiscoveryService {
  if (!instance) {
    instance = new JellyfinDiscoveryService()
  }
  return instance
}
