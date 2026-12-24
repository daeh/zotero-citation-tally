import { config } from '../package.json'

import Addon from './addon'

// The registered addon is configurable so disabling and enabling loads a fresh instance.
if (!(config.addonInstance in Zotero)) {
  _globalThis.addon = new Addon()
  Object.defineProperty(_globalThis, 'ztoolkit', { get: () => addon.data.ztoolkit })
  Object.defineProperty(Zotero, config.addonInstance, { value: addon, configurable: true })
}
