import { realpathSync, statSync } from 'node:fs'
import path from 'node:path'

const isolationVariable = 'TOTALITY_R6_DISPOSABLE_ROOT'

interface AcceptanceApp {
  isPackaged: boolean
  getPath(name: 'userData' | 'sessionData'): string
  setPath(name: 'userData' | 'sessionData', value: string): void
  disableHardwareAcceleration(): void
}

/** Dev-only opt-in. Reject bad isolation before any application services start. */
export function configureDisposableAcceptance(app: AcceptanceApp, root = process.env[isolationVariable]): boolean {
  if (root === undefined) return false
  const invalid = () => new Error('R6 requires a fresh, canonical disposable profile in an unpackaged application')
  if (app.isPackaged || !path.isAbsolute(root) || !path.basename(root).startsWith('safe-operation-')) throw invalid()
  const profile = path.join(root, 'profile', 'electron')
  if (path.relative(root, realpathSync(root)) || path.relative(profile, realpathSync(profile)) || !statSync(profile).isDirectory()) throw invalid()
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)
  if (path.relative(profile, app.getPath('userData')) || path.relative(profile, app.getPath('sessionData'))) throw invalid()
  app.disableHardwareAcceleration()
  return true
}
