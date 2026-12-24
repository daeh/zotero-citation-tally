/**
 * Real-Zotero runtime smoke: fails when the plugin cannot fully start on this
 * platform. Linux (CI) has no hidden DOM window — the exact condition that
 * bricked v0.0.14 — so a full-capability startup here is the release gate.
 *
 * Runs inside the scaffold's Zotero test window (mocha). Assertions are
 * dependency-free throws; this file is bundled by the scaffold, not by the
 * Node test runner (`.spec.ts` keeps it out of the `*.test.ts` glob), and is
 * excluded from tsconfig.test.json.
 */

import { config } from '../../package.json'

import type Addon from '../../src/addon'

function plugin(): Addon {
  const instance: unknown = Reflect.get(Zotero, config.addonInstance)
  ok(instance && typeof instance === 'object' && 'data' in instance && 'api' in instance, 'addon instance missing')
  return instance as Addon
}
declare function describe(title: string, fn: (this: { timeout: (ms: number) => void }) => void): void
declare function it(title: string, fn: () => void | Promise<void>): void

/** Installation-wide links that zotero-plugin-toolkit ≤5 registered; this plugin uses neither. */
const TOOLKIT_BRIDGE_LINKS = ['zotero://plugin', 'zotero://ztoolkit-debug']

function ok(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

describe('Citation Tally runtime', function () {
  this.timeout(30000)

  it('registers no zotero-plugin-toolkit bridge links', () => {
    const handler = Services.io.getProtocolHandler('zotero').wrappedJSObject
    ok(handler && '_extensions' in handler, 'protocol extensions unavailable')
    const extensions = handler._extensions
    ok(extensions && typeof extensions === 'object', 'invalid protocol extension registry')
    const registered = Object.keys(extensions)
    const found = TOOLKIT_BRIDGE_LINKS.filter((key) => registered.includes(key))
    ok(found.length === 0, `toolkit bridge links registered: ${found.join(', ')}`)
  })

  it('initializes fully', () => {
    const addon = plugin()
    ok(/^11\./.test(Zotero.version), 'runtime must be Zotero 11')
    ok(addon.data.initialized === true, 'plugin did not initialize')
  })

  it('registered the preference pane, item column and both menus', () => {
    const registered = plugin().data.registrations
    ok(registered, 'registration IDs missing')
    ok(
      registered.selection && registered.retally && registered.selection !== registered.retally,
      'menu registration failed',
    )
    ok(Zotero.ItemTreeManager.isCustomColumn(registered.column), 'column was not registered')
    ok(
      Zotero.PreferencePanes.pluginPanes.some((pane) => pane.id === registered.prefs),
      'missing preference pane',
    )
  })

  it('renders stored citation data without provider requests', async () => {
    const key = plugin().data.registrations?.column
    ok(key, 'column missing')
    const item = new Zotero.Item('book')
    item.setField('extra', 'Citations: 25 (Crossref) [2026-01-01]')
    const data = Zotero.ItemTreeManager.getCustomCellData(item, key)
    ok(data.includes('"25"'), 'incorrect citation count')
  })

  it('updates a saved item, preserving unrelated Extra lines and Date Modified', async () => {
    const instance = plugin()
    const testing = instance.api.testing
    ok(instance.data.env === 'test' && testing, 'expected the isolated Scaffold test build')
    ok(Zotero.Prefs.get(config.prefsPrefix + '.fetchOnAdd', true) === 'false', 'fetch-on-add must be off')
    ok(Zotero.Prefs.get(config.prefsPrefix + '.autoUpdate', true) === 'never', 'automatic scans must be off')
    const item = new Zotero.Item('journalArticle')
    const date = '2001-02-03 04:05:06'
    item.setField('dateModified', date)
    item.setField('title', 'Citation Tally synthetic integration record')
    item.setField('DOI', '10.1000/example')
    item.setField('extra', 'Retain this line\nCitations: 5 (Crossref) [2001-02-03]\nCitation Key: synthetic')
    const original = testing.fetch
    let calls = 0
    try {
      testing.fetch = async (url, init) => {
        calls++
        ok(init?.signal && !init.signal.aborted, 'missing live request signal')
        if (String(url) === 'https://api.semanticscholar.org/graph/v1/paper/DOI:10.1000/example?fields=citationCount') {
          return new Response(JSON.stringify({ citationCount: 17 }), { status: 200 })
        }
        ok(
          String(url) ===
            'https://api.crossref.org/works/10.1000/example/transform/application/vnd.citationstyles.csl+json',
          'unexpected Crossref URL',
        )
        return new Response(JSON.stringify({ 'is-referenced-by-count': 37 }), { status: 200 })
      }
      await item.saveTx()
      ok(item.dateModified === date, 'test setup did not preserve the old date')
      const { items, incomplete } = await testing.loadItems([item.id])
      ok(!incomplete && items.length === 1, 'failed to load the saved record')
      ok(await testing.updateItem(items[0], ['crossref', 'semanticscholar']), 'update did not complete')
      ok(calls === 2, 'expected two synthetic lookups')
      await item.reload(['primaryData', 'itemData'], true)
      ok(item.dateModified === date, 'update changed Date Modified')
      const lines = item.getField('extra').split('\n')
      ok(
        lines.length === 4 && lines[0] === 'Retain this line' && lines[3] === 'Citation Key: synthetic',
        'Extra changed',
      )
      ok(/^Citations: 37 \(Crossref\) \[\d{4}-\d{2}-\d{2}\]$/.test(lines[1]), 'missing replacement stamp')
      ok(/^Citations: 17 \(SemanticScholar\) \[\d{4}-\d{2}-\d{2}\]$/.test(lines[2]), 'missing Semantic Scholar stamp')
    } finally {
      testing.fetch = original
      if (item.id) await item.eraseTx()
    }
  })

  it('resolved full Web API capabilities without a hidden window', () => {
    const addon = plugin()
    const report = addon.data.runtimeBridge
    ok(report, 'runtime bridge report missing')
    Zotero.debug(
      `[runtime-smoke] provider=${String(report.provider)} zotero=${String(Zotero.version)} platform=${String(
        Zotero.platformMajorVersion,
      )}`,
    )
    ok(report.semanticScholarAvailable === true, `degraded runtime: provider=${String(report.provider)}`)
    ok(
      report.provider === 'import-global-properties' || report.provider === 'bootstrap-global',
      `unexpected provider: ${String(report.provider)}`,
    )
  })

  it('bundle-realm signals integrate with fetch (self-test)', async () => {
    const addon = plugin()
    const result = await addon.api.runtimeSelfTest()
    ok(result.ok === true, `runtime self-test failed: ${JSON.stringify(result)}`)
  })
})
