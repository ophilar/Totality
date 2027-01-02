
/**
 * CredentialEncryptionService
 *
 * Provides encryption/decryption for sensitive credentials using Electron's safeStorage API.
 * This ensures credentials are encrypted at rest using OS-level encryption mechanisms:
 * - Windows: DPAPI (Data Protection API)
 * - macOS: Keychain
 * - Linux: libsecret
 *
 * The service encrypts sensitive fields within connection configs and settings
 * before storing them in the SQLite database.
 */

import { safeStorage } from 'electron'
import { CREDENTIAL_SETTING_KEYS } from '../../shared/settingKeys'

// Fields that should be encrypted in connection configs
const SENSITIVE_CONFIG_FIELDS = [
  'token',
  'accessToken',
  'apiKey',
  'password',
  'secret',
]

// Prefix to identify encrypted values
const ENCRYPTED_PREFIX = 'ENC:'

export class CredentialEncryptionService {
  private readonly availability: Promise<boolean>
  private lastDecryptionFailed = false

  /**
   * Check if any decryption has failed since last check.
   * Resets the flag after reading.
   */
  hasDecryptionFailed(): boolean {
    const failed = this.lastDecryptionFailed
    this.lastDecryptionFailed = false
    return failed
  }

  constructor() {
    this.availability = safeStorage.isAsyncEncryptionAvailable().then(isAvailable => {
      const secureBackendAvailable = process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text'
      const encryptionAvailable = isAvailable && secureBackendAvailable
      if (!encryptionAvailable) console.warn('[CredentialEncryption] Secure storage unavailable; sensitive writes will be rejected')
      else console.log('[CredentialEncryption] Encryption available using OS secure storage')
      return encryptionAvailable
    })
  }

  /**
   * Check if encryption is available on this platform
   */
  async isEncryptionAvailable(): Promise<boolean> {
    return this.availability
  }

  /**
   * Encrypt a string value
   * Returns the encrypted value prefixed with 'ENC:' for identification
   */
  async encrypt(value: string): Promise<string> {
    if (!value) return value
    if (!await this.availability) throw new Error('OS credential encryption unavailable')

    try {
      const encrypted = await safeStorage.encryptStringAsync(value)
      // Convert to base64 for storage
      return ENCRYPTED_PREFIX + encrypted.toString('base64')
    } catch (error) {
      console.error('[CredentialEncryption] Failed to encrypt value:', error)
      throw new Error(
        `[CredentialEncryption] Encryption failed — refusing to store credential as plaintext: ${error instanceof Error ? error.message : String(error)}`
      )
    }
  }

  /**
   * Decrypt a string value
   * Only decrypts values that have the 'ENC:' prefix
   */
  async decrypt(value: string): Promise<string> {
    if (!value) return value

    // Only decrypt values with our prefix
    if (!value.startsWith(ENCRYPTED_PREFIX)) {
      return value
    }
    if (!await this.availability) throw new Error('OS credential encryption unavailable')

    try {
      const encryptedBase64 = value.slice(ENCRYPTED_PREFIX.length)
      const encryptedBuffer = Buffer.from(encryptedBase64, 'base64')
      const decrypted = await safeStorage.decryptStringAsync(encryptedBuffer)
      return decrypted.result
    } catch (error) {
      console.error('[CredentialEncryption] Failed to decrypt value — credential must be re-entered:', error)
      this.lastDecryptionFailed = true
      throw new Error(`[CredentialEncryption] Decryption failed — credential must be re-entered: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Check if a value is encrypted
   */
  isEncrypted(value: string): boolean {
    return value?.startsWith(ENCRYPTED_PREFIX) ?? false
  }

  /**
   * Encrypt sensitive fields in a connection config object
   * Returns a new object with sensitive fields encrypted
   */
  async encryptConnectionConfig(config: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!config) return config

    const encrypted: Record<string, unknown> = { ...config }

    for (const field of SENSITIVE_CONFIG_FIELDS) {
      if (typeof encrypted[field] === 'string' && encrypted[field]) {
        // Don't re-encrypt already encrypted values
        if (!this.isEncrypted(encrypted[field] as string)) {
          encrypted[field] = await this.encrypt(encrypted[field] as string)
        }
      }
    }

    return encrypted
  }

  /**
   * Decrypt sensitive fields in a connection config object
   * Returns a new object with sensitive fields decrypted
   */
  async decryptConnectionConfig(config: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!config) {
      return config
    }

    const decrypted: Record<string, unknown> = { ...config }

    for (const field of SENSITIVE_CONFIG_FIELDS) {
      if (typeof decrypted[field] === 'string' && decrypted[field]) {
        decrypted[field] = await this.decrypt(decrypted[field] as string)
      }
    }

    return decrypted
  }

  /**
   * Check if a settings key should be encrypted
   */
  isSensitiveSetting(key: string): boolean {
    return CREDENTIAL_SETTING_KEYS.has(key)
  }

  /**
   * Encrypt a setting value if it's a sensitive key
   */
  async encryptSetting(key: string, value: string): Promise<string> {
    if (!this.isSensitiveSetting(key)) return value

    // Don't re-encrypt already encrypted values
    if (this.isEncrypted(value)) {
      return value
    }

    return this.encrypt(value)
  }

  /**
   * Decrypt a setting value if it's encrypted
   */
  async decryptSetting(key: string, value: string): Promise<string> {
    if (!this.isSensitiveSetting(key)) {
      return value
    }

    return this.decrypt(value)
  }

  /**
   * Migrate existing plain-text credentials to encrypted format
   * Call this during app initialization to encrypt any existing unencrypted credentials
   */
  async migrateCredentials(
    getMediaSources: () => Promise<Array<{ source_id: string; connection_config: string }>>,
    updateMediaSource: (sourceId: string, connectionConfig: string) => Promise<void>,
    getSettings: () => Promise<Record<string, string>>,
    setSetting: (key: string, value: string) => Promise<void>
  ): Promise<{ sourcesEncrypted: number; settingsEncrypted: number }> {
    let sourcesEncrypted = 0
    let settingsEncrypted = 0

    if (!await this.availability) throw new Error('OS credential encryption unavailable; credential migration cannot proceed')

    console.log('[CredentialEncryption] Starting credential migration...')

    // Migrate media source credentials
    const sources = await getMediaSources()
    for (const source of sources) {
      try {
        const config = JSON.parse(source.connection_config)
        let needsUpdate = false

        // Check if any sensitive field is unencrypted
        for (const field of SENSITIVE_CONFIG_FIELDS) {
          if (typeof config[field] === 'string' && config[field] && !this.isEncrypted(config[field])) {
            needsUpdate = true
            break
          }
        }

        if (needsUpdate) {
          const encrypted = await this.encryptConnectionConfig(config)
          await updateMediaSource(source.source_id, JSON.stringify(encrypted))
          sourcesEncrypted++
          console.log(`[CredentialEncryption] Encrypted credentials for source: ${source.source_id}`)
        }
      } catch (error) {
        throw new Error(`[CredentialEncryption] Failed to migrate source ${source.source_id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    // Migrate sensitive settings
    const settings = await getSettings()
    for (const key of CREDENTIAL_SETTING_KEYS) {
      const value = settings[key]
      if (value && !this.isEncrypted(value)) {
        try {
          const encrypted = await this.encrypt(value)
          await setSetting(key, encrypted)
          settingsEncrypted++
          console.log(`[CredentialEncryption] Encrypted setting: ${key}`)
        } catch (error) {
          throw new Error(`[CredentialEncryption] Failed to migrate setting ${key}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }

    console.log(`[CredentialEncryption] Migration complete: ${sourcesEncrypted} sources, ${settingsEncrypted} settings encrypted`)
    return { sourcesEncrypted, settingsEncrypted }
  }
}

// Singleton instance
let credentialEncryptionInstance: CredentialEncryptionService | null = null

export function getCredentialEncryptionService(): CredentialEncryptionService {
  if (!credentialEncryptionInstance) {
    credentialEncryptionInstance = new CredentialEncryptionService()
  }
  return credentialEncryptionInstance
}
