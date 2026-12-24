import { startAutomaticUpdate } from './modules/citationAutoupdate'
import {
  BasicRegistrar,
  cancelManualUpdate,
  cancelMonthlyCleanup,
  scheduleMonthlyCleanup,
  UIRegistrar,
} from './modules/citationTally'
import { closeDegradedNotice, maybeShowProactiveDegradedNotice } from './modules/degradedNotice'
import { work } from './modules/items'
import { bindPrefsPane, closePrefsPanes } from './modules/preferenceScript'
import { closeFeedback } from './modules/progress'
import {
  closeSemanticScholarWarning,
  flushPendingSemanticScholarWarning,
  getSemanticScholarClient,
  isSemanticScholarAvailable,
  shutdownSemanticScholarClient,
} from './modules/semanticScholarClient'
import { initLocale } from './utils/locale'

let ready = false
let startup: Promise<void> | undefined
const windows = new Set<_ZoteroTypes.MainWindow>()

function onStartup() {
  return (startup ??= initialize())
}

async function initialize() {
  await Promise.all([Zotero.initializationPromise, Zotero.unlockPromise, Zotero.uiReadyPromise])
  // A disable during the waits above must not initialize anything.
  if (!addon.data.alive) return

  initLocale()

  addon.data.runtimeBridge = _globalThis.__runtimeBridgeReport

  const prefs = await BasicRegistrar.registerPrefs()
  if (!addon.data.alive) {
    Zotero.PreferencePanes.unregister(prefs)
    return
  }

  // Key changes must be observed before any lookup can start. In the degraded
  // runtime the client is never constructed, but startup still has to finish.
  if (isSemanticScholarAvailable()) {
    getSemanticScholarClient().registerObserver()
  }

  // Register citation count notifier to detect new items
  UIRegistrar.registerNotifier()

  const column = UIRegistrar.registerCitationColumn()
  const selection = UIRegistrar.registerCitationCountMenuItem()
  const retally = UIRegistrar.registerRetallyCitationsMenuItem((owner) => void startAutomaticUpdate('manual', owner))
  if (!column || !selection || !retally || !prefs) throw new Error('Citation Tally registration failed')
  addon.data.registrations = { column, selection, retally, prefs }
  UIRegistrar.registerThemeObservers()
  ready = true
  for (const win of Zotero.getMainWindows()) onMainWindowLoad(win)

  // A disable during window setup must not start background work.
  if (!addon.data.alive) return

  // Start automatic citation updates if enabled
  void startAutomaticUpdate()

  // Schedule cleanup of ignored items
  scheduleMonthlyCleanup()

  // Mark initialized as true to confirm plugin loading status
  // outside of the plugin (e.g. scaffold testing process)
  addon.data.initialized = true
}

function onMainWindowLoad(win: _ZoteroTypes.MainWindow) {
  if (!ready || !addon.data.alive || win.closed || windows.has(win)) return
  windows.add(win)
  win.MozXULElement.insertFTLIfNeeded(addon.data.config.addonRef + '-addon.ftl')
  UIRegistrar.registerWindowThemeListener(win)
  flushPendingSemanticScholarWarning()
  maybeShowProactiveDegradedNotice()
}

function onMainWindowUnload(win: _ZoteroTypes.MainWindow) {
  windows.delete(win)
  UIRegistrar.unregisterWindowThemeListener(win)
  closeFeedback(win)
  closeSemanticScholarWarning(win)
  closeDegradedNotice(win)
}

/** Run every teardown step even when one throws; log failures and continue. */
function runTeardownSteps(steps: readonly (() => void)[]): void {
  for (const step of steps) {
    try {
      step()
    } catch (e) {
      ztoolkit.log('Citation Tally teardown step failed', e)
    }
  }
}

function onShutdown(): void {
  // Set before teardown so reentrant callbacks already see the plugin as dead.
  if (!addon.data.alive) return
  addon.data.alive = false
  addon.data.initialized = false
  ready = false
  windows.clear()
  // Cancel work before unregistering UI. Every step has to run: if one throws and
  // the delete below is skipped, the stale Zotero[addonInstance] makes the
  // index.ts guard keep the old instance when the plugin is re-enabled.
  runTeardownSteps([
    () => work.stop(),
    cancelMonthlyCleanup,
    cancelManualUpdate,
    closePrefsPanes,
    () => closeFeedback(),
    () => UIRegistrar.unregisterNotifier(),
    () => shutdownSemanticScholarClient(),
    () => closeDegradedNotice(),
    () => ztoolkit.unregisterAll(),
    () => UIRegistrar.unregisterThemeObservers(),
    () => addon.data.dialog?.window?.close(),
  ])
  // Remove addon object
  Reflect.deleteProperty(Zotero, addon.data.config.addonInstance)
}

export default { onStartup, onShutdown, onMainWindowLoad, onMainWindowUnload, bindPrefsPane }
