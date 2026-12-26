import { ensureCryptoRandomUUID } from '../lan-access.js'
import { LanAccessPanel } from './lan-access-panel.js'
import type { CodingNsClientFeatureModule } from './types.js'

/**
 * 局域网访问DSH模块。
 */
export const lanAccessFeature: CodingNsClientFeatureModule = {
  descriptor: {
    name: 'lanAccess',
    version: '0.2.0',
    enabledByDefault: true,
    dependencies: [],
    runtime: 'client',
    ui: {
      label: 'LAN access to DSH',
      description: 'Access DSH through a LAN IP, provide crypto.randomUUID when needed, and forward the listener to the current DSH Web port.',
      labelKey: 'feature.lanAccess.label',
      descriptionKey: 'feature.lanAccess.description',
      order: 10,
      alwaysEnabled: true,
    },
  },
  start: () => {
    ensureCryptoRandomUUID()
  },
  settingsPanel: LanAccessPanel,
}
