import { config } from '../package.json'

import hooks from './hooks'
import { updateItem } from './modules/citationTally'
import { loadItems } from './modules/items'
import { runtimeSelfTest } from './utils/runtimeSelfTest'
import { createZToolkit } from './utils/ztoolkit'

import type { DialogHelper } from 'zotero-plugin-toolkit'

const rejectTestRequest: typeof fetch = () =>
  Promise.reject(new Error('Provider requests must be mocked in the test profile'))

class Addon {
  public data: {
    alive: boolean
    config: typeof config
    // Env type, see build.js
    env: typeof __env__
    initialized?: boolean
    registrations?: { column: string; selection: string; retally: string; prefs: string }
    /** Bootstrap bridge outcome, exposed for diagnostics and the CI runtime smoke. */
    runtimeBridge?: RuntimeBridgeReport
    ztoolkit: ZToolkit
    locale?: {
      current: Localization
    }
    dialog?: DialogHelper
  }
  // Lifecycle hooks
  public hooks: typeof hooks
  public readonly api = {
    runtimeSelfTest,
    // Only Scaffold's disposable test build exposes the provider seam.
    ...(__env__ === 'test' ? { testing: { fetch: rejectTestRequest, updateItem, loadItems } } : {}),
  }

  constructor() {
    this.data = {
      alive: true,
      config,
      env: __env__,
      initialized: false,
      ztoolkit: createZToolkit(),
    }
    this.hooks = hooks
  }
}

export default Addon
