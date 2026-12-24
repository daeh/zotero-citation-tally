import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

import * as citationTypes from '../src/modules/citationTypes.ts'
import * as errorHelpers from '../src/utils/errors.ts'
import * as extraField from '../src/utils/extraField.ts'
import * as identifiers from '../src/utils/identifiers.ts'
import * as temporalParse from '../src/utils/temporalParse.ts'
import * as ignoreStore from '../src/utils/ignoreStore.ts'
import * as titleLookup from '../src/utils/titleLookup.ts'
import * as work from '../src/utils/work.ts'

const compiled = new Map<string, string>()
function load<T>(name: string, globals: object, expose = ''): T {
  const file = new URL('../src/modules/' + name + '.ts', import.meta.url)
  if (!compiled.has(name))
    compiled.set(
      name,
      ts.transpileModule(readFileSync(file, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ESNext },
      }).outputText,
    )
  const exports = {}
  runInNewContext(compiled.get(name) + '\n' + expose, { ...globals, exports }, { filename: file.pathname })
  return exports as T
}

class Item {
  id = 1
  deleted = false
  regular = true
  editable = true
  isFeedItem = false
  loaded = false
  doi = '10.1000/example'
  extra = 'Citations: 7 (Crossref) [2020-01-01]'
  isRegularItem() {
    return this.regular
  }
  isEditable() {
    return this.editable
  }
  getField(field: string) {
    if (!this.loaded) throw Object.assign(new Error('unloaded'), { name: 'UnloadedDataException' })
    return field === 'extra' ? this.extra : field === 'DOI' ? this.doi : ''
  }
}

type Owner = { closed: boolean }
type Handler = (e: null, context: { items: Item[]; menuElem: { ownerDocument: { defaultView: Owner } } }) => void
type Notify = (event: string, type: string, ids: number[]) => void | Promise<void>

function fixture({ available = true, realtime = false } = {}) {
  const items = new Map<number, Item>()
  const add = (id: number) => {
    const item = Object.assign(new Item(), { id })
    items.set(id, item)
    return item
  }
  const lifecycle: string[] = []
  const track = (name: string) => () => {
    lifecycle.push(name)
  }
  const owner = {
    closed: false,
    MozXULElement: { insertFTLIfNeeded: track('ftl') },
    matchMedia: () => ({ addEventListener: track('listen'), removeEventListener: track('unlisten') }),
  }
  const state = {
    search: async (): Promise<number[]> => [],
    wait: async () => {},
    resolve: async (ids: number[]) => ids.toReversed().flatMap((id) => items.get(id) ?? []),
    update: async (_item: Item) => true,
    current: owner as Owner | null,
    viewLoaded: true,
    now: 0,
    sort: 0,
    refresh: 0,
    warnings: 0,
  }
  const prefs: Record<string, string | boolean> = {
    fetchOnAdd: 'true',
    databaseOrder: 'crossref',
    autoUpdate: 'startup',
  }
  const notices: { text: string; owner: Owner }[] = []
  const partial: number[] = []
  const chunks: number[][] = []
  const errors: string[] = []
  let notify: Notify = () => assert.fail('not registered')
  let select: Handler = () => assert.fail('not registered')
  let column: (item: Item) => string = () => assert.fail('not registered')
  const modules: Record<string, unknown> = {
    '../utils/errors': errorHelpers,
    '../utils/identifiers': identifiers,
    '../utils/temporalParse': temporalParse,
    '../utils/extraField': extraField,
    '../utils/work': work,
    '../utils/ignoreStore': ignoreStore,
    '../utils/titleLookup': titleLookup,
    '../utils/log': { debugLog: () => {}, debugLogLazy: () => {} },
    '../utils/locale': {
      getLocaleID: (id: string) => id,
      initLocale: track('locale'),
      getString: (id: string, options?: { args?: { count?: number } }) => {
        if (id === 'progress-incomplete') partial.push(options?.args?.count ?? -1)
        return id === 'database-crossref' ? 'Crossref' : id
      },
    },
    '../utils/prefs': {
      getPref: (key: string) => prefs[key],
      setPref: (k: string, v: string) => {
        prefs[k] = v
      },
    },
    './degradedNotice': {
      notifySemanticScholarUnavailable: () => {
        if (!available) state.warnings++
      },
      maybeShowProactiveDegradedNotice: () => {},
      closeDegradedNotice: () => {},
    },
    './semanticScholarClient': {
      isSemanticScholarAvailable: () => available,
      getSemanticScholarClient: () => ({ registerObserver: track('key') }),
      flushPendingSemanticScholarWarning: () => {},
      closeSemanticScholarWarning: () => {},
      shutdownSemanticScholarClient: track('shutdown-client'),
    },
    './preferenceScript': { closePrefsPanes: track('close-prefs') },
    './citationTypes': citationTypes,
  }
  const addon = {
    data: {
      alive: true,
      config: { addonName: 'Test', addonInstance: 'Plugin', addonRef: 'test', addonID: 'test@invalid' },
      registrations: { column: 'key' },
    },
  }
  const zotero = {
    Plugin: addon,
    PreferencePanes: {
      register: async () => {
        lifecycle.push('prefs')
        return 'pane'
      },
    },
    Prefs: { registerObserver: () => Symbol(), unregisterObserver: track('unregister-theme') },
    Item,
    debug: (message: string) => errors.push(message),
    Items: {
      exists: (id: number) => items.has(id),
      getAsync: (group: number[]) => {
        chunks.push(group)
        return state.resolve(group)
      },
      loadDataTypes: (group: Item[], fields: string[]) => {
        assert.equal(fields.join(','), 'itemData')
        group.forEach((item) => {
          item.loaded = true
        })
      },
    },
    getMainWindow: () => state.current,
    getMainWindows: () => [
      {
        ...owner,
        ZoteroPane: {
          libraryViews: [
            {
              loaded: state.viewLoaded,
              itemsView: {
                getSortFields: () => ['key'],
                sort: () => state.sort++,
              },
            },
          ],
        },
      },
    ],
    Libraries: { userLibraryID: 1 },
    Search: class {
      addCondition() {}
      search() {
        return state.search()
      }
    },
    MenuManager: {
      registerMenu: ({ menus, menuID }: { menus: { onCommand: Handler }[]; menuID: string }) => {
        if (menuID.endsWith('update-citations')) select = menus[0].onCommand
        return menuID
      },
    },
    ItemTreeManager: {
      registerColumn: (options: { dataProvider: typeof column }) => {
        column = options.dataProvider
        return 'key'
      },
      refreshColumns: () => {
        state.refresh++
        void notify('refresh', 'itemtree', [])
      },
    },
    Notifier: {
      unregisterObserver: track('unregister-notifier'),
      registerObserver: (observer: { notify: Notify }) => {
        notify = observer.notify
        return 'id'
      },
    },
  }
  const timers = new Map<number, () => void>()
  let timerID = 0
  const globals = {
    addon,
    Zotero: zotero,
    Services: { io: { offline: false, connectivity: true } },
    Temporal,
    performance: { now: () => state.now },
    queueMicrotask,
    rootURI: 'root/',
    _globalThis: {},
    require: (id: string) =>
      modules[id] ?? modules[id.replace('./modules/', './').replace('./utils/', '../utils/')] ?? {},
    ztoolkit: {
      log: (...args: unknown[]) => errors.push(args.join(' ')),
      unregisterAll: track('unregister-all'),
      ProgressWindow: class {
        owner: Owner
        constructor(_: string, opts: { window: Owner; closeTime: number }) {
          assert.equal(opts.closeTime, -1)
          this.owner = opts.window
        }
        createLine({ text }: { text: string }) {
          notices.push({ text, owner: this.owner })
          return this
        }
        show() {}
        changeLine() {}
        close() {}
      },
    },
    setTimeout: (callback: () => void, ms: number) => {
      const token = ++timerID
      if (ms === 30_000) timers.set(token, callback)
      return token
    },
    clearTimeout: (token: number) => timers.delete(token),
  }
  const access = load<{ work: work.WorkScope }>('items', globals)
  modules['./items'] = access
  const progress = load<{ closeFeedback: (owner: Owner) => void }>('progress', globals)
  modules['./progress'] = progress
  const tally = load<{
    UIRegistrar: {
      registerNotifier(): void
      registerCitationCountMenuItem(): void
      registerCitationColumn(): void
    }
    cleanup: () => Promise<void>
    override: (fn: (item: Item) => Promise<boolean>) => void
    Helpers: object
  }>(
    'citationTally',
    globals,
    'exports.cleanup=()=>IgnoredItemsManager.cleanupNonExistentItems(); exports.override = fn=>{updateLocked=fn}',
  )
  tally.override((item) => state.update(item))
  tally.UIRegistrar.registerNotifier()
  tally.UIRegistrar.registerCitationCountMenuItem()
  tally.UIRegistrar.registerCitationColumn()
  modules['./citationTally'] = tally
  const scan = load<{
    startAutomaticUpdate: (trigger: 'startup' | 'manual', owner?: Owner) => Promise<void> | undefined
  }>('citationAutoupdate', globals)
  // Exercise the actual guard, pacing, and queue with a controllable discovery phase.
  if (!realtime) access.work.sleep = () => state.wait()
  modules['./citationAutoupdate'] = scan
  const { default: hooks } = load<{
    default: {
      onStartup(): Promise<void>
      onShutdown(): void
      onMainWindowLoad(owner: Owner): void
      onMainWindowUnload(owner: Owner): void
    }
  }>('../hooks', globals)
  return {
    hooks,
    io: globals.Services.io,
    timers,
    runRetry() {
      assert.equal(timers.size, 1)
      const [id, fire] = [...timers][0]
      timers.delete(id)
      fire()
    },
    lifecycle,
    zotero,
    partial,
    owner,
    state,
    add,
    items,
    notices,
    chunks,
    errors,
    notify,
    column,
    prefs,
    addon,
    scan: scan.startAutomaticUpdate,
    close: progress.closeFeedback,
    cleanup: tally.cleanup,
    select: (list: Item[], win: Owner = owner) =>
      select(null, { items: list, menuElem: { ownerDocument: { defaultView: win } } }),
  }
}

test('overlapping selection and notifier batches preserve FIFO and detach only their own feedback', async () => {
  const f = fixture()
  const a = f.add(1),
    b = f.add(2),
    c = f.add(3)
  const gate = Promise.withResolvers<void>()
  const order: number[] = []
  f.state.update = async (item) => {
    assert.equal(item.loaded, true)
    order.push(item.id)
    if (order.length === 1) await gate.promise
    return true
  }
  const second = { closed: false }
  f.select([a, b, a])
  f.notify('add', 'item', [c.id])
  f.select([b], second)
  await setImmediate()
  assert.deepEqual(order, [1])
  assert.equal(f.notices.find((x) => x.text === 'progress-queued')?.owner, second)
  f.owner.closed = true
  f.close(f.owner)
  f.state.current = null
  gate.resolve()
  await setImmediate()
  assert.deepEqual(order, [1, 2, 3, 2])
  assert.equal(f.notices.filter((x) => x.text === 'progress-items-updated').length, 1)
  assert.equal(f.notices.at(-1)?.owner, second)
  assert.deepEqual(f.errors, [])
})

test('notifier ignores ineligible rows silently and loads in bounded groups', async () => {
  const f = fixture()
  const ids = Array.from({ length: 205 }, (_, i) => {
    f.add(i + 1).regular = false
    return i + 1
  })
  f.notify('add', 'item', ids)
  await setImmediate()
  assert.deepEqual(
    f.chunks.map((group) => group.length),
    [100, 100, 5],
  )
  assert.equal(f.notices.length, 0)
  f.select([f.add(400)])
  await setImmediate()
  assert.equal(f.notices.at(-1)?.text, 'progress-items-updated')
})

test('one startup/Tools guard covers discovery, delay, window closure and completion', async () => {
  const f = fixture({ available: false })
  f.prefs.databaseOrder = 'crossref,semanticscholar'
  f.add(1)
  let processed = 0
  f.state.update = async () => {
    processed++
    return true
  }
  const discovery = Promise.withResolvers<number[]>()
  const delay = Promise.withResolvers<void>()
  let scans = 0
  f.state.search = () => {
    scans++
    return discovery.promise
  }
  f.state.wait = () => delay.promise
  const first = f.scan('startup')
  const other = { closed: false }
  f.scan('manual', other)
  discovery.resolve([1])
  await setImmediate()
  f.owner.closed = true
  f.close(f.owner)
  f.state.current = null
  f.scan('manual', other)
  assert.equal(scans, 1)
  assert.equal(f.state.warnings, 0)
  assert.deepEqual(
    f.notices.map((n) => n.text),
    ['progress-retally-running', 'progress-retally-running'],
  )
  delay.resolve()
  await first
  assert.equal(processed, 1)
  const next = f.scan('manual', other)
  f.scan('manual', other)
  await next
  assert.equal(scans, 2)
  assert.equal(f.state.warnings, 1)
  assert.equal(f.notices.filter((n) => n.text === 'progress-retally-running').length, 3)
})

test('cold counts recover and re-sort once, without throwing for non-item rows', async () => {
  const f = fixture()
  const item = f.add(1)
  assert.equal(f.column(item), '-')
  assert.equal(f.column(item), '-')
  await setImmediate()
  assert.equal(f.state.refresh, 1)
  assert.equal(f.state.sort, 1)
  assert.equal(f.chunks.length, 1)
  assert.match(f.column(item), /7/)
  assert.equal(f.column(Object.create(null)), '-')
})

test('cleanup preserves concurrent writes and uncertain items, removing only confirmed deletions', async () => {
  const f = fixture()
  f.add(1)
  f.add(2).deleted = true
  const row = { title: 'test', matched: true }
  f.prefs.semanticScholarTitleHistory = titleLookup.serializeTitleHistory({ 1: row, 2: row, 3: row })
  f.state.resolve = async () => {
    f.prefs.semanticScholarTitleHistory = titleLookup.serializeTitleHistory({ 1: row, 2: row, 3: row, 4: row })
    return [...f.items.values()]
  }
  await f.cleanup()
  assert.deepEqual(Object.keys(titleLookup.parseTitleHistory(String(f.prefs.semanticScholarTitleHistory))), ['1', '4'])
  f.state.resolve = async () => {
    throw new Error('temporary failure')
  }
  f.add(4)
  await f.cleanup()
  assert.deepEqual(Object.keys(titleLookup.parseTitleHistory(String(f.prefs.semanticScholarTitleHistory))), ['1', '4'])
})

test('defers title-only items across chunk boundaries while preserving ID order', async () => {
  const f = fixture()
  f.prefs.databaseOrder = 'semanticscholar'
  f.prefs.semanticScholarTitleLookup = true
  const selected = Array.from({ length: 102 }, (_, i) => f.add(i + 1))
  selected[0].doi = ''
  selected[100].doi = ''
  const order: number[] = []
  f.state.update = async (item) => {
    order.push(item.id)
    return true
  }
  f.select(selected)
  await setImmediate()
  assert.deepEqual(order.slice(-4), [100, 102, 1, 101])
})

test('a scan waiting behind a manual update rechecks freshness before fetching', async () => {
  const f = fixture()
  const item = f.add(2)
  const save = Promise.withResolvers<void>()
  let processed = 0
  f.state.update = async () => {
    processed++
    await save.promise
    item.extra = 'Citations: 8 (Crossref) [' + Temporal.Now.plainDateISO().toString() + ']'
    return true
  }
  f.select([item])
  await setImmediate()
  f.state.search = async () => [2]
  const scan = f.scan('startup')
  await setImmediate()
  assert.equal(processed, 1)
  save.resolve()
  await scan
  assert.equal(processed, 1)
  assert.deepEqual(f.errors, [])
})

test('retry a transient item read once and preserve the captured order', async () => {
  const f = fixture()
  const selected = [f.add(3), f.add(1)]
  const resolve = f.state.resolve
  f.state.resolve = async () => {
    f.state.resolve = resolve
    throw new Error('temporary')
  }
  const order: number[] = []
  f.state.update = async (item) => {
    order.push(item.id)
    return true
  }
  f.select(selected)
  await setImmediate()
  assert.deepEqual(order, [3, 1])
  assert.equal(f.chunks.length, 2)
  assert.equal(f.notices.at(-1)?.text, 'progress-items-updated')
})

for (const source of ['selection', 'add', 'scan']) {
  test(source + ' finishes the readable group and reports the actual count on partial failure', async () => {
    const f = fixture()
    const selected = Array.from({ length: 102 }, (_, i) => f.add(i + 1))
    const ids = selected.map((item) => item.id)
    const load = f.zotero.Items.loadDataTypes
    f.zotero.Items.loadDataTypes = (group, fields) => {
      if (group.length === 100) throw new Error('read failed')
      load(group, fields)
    }
    f.state.update = async (item) => item.id === 102
    f.state.search = async () => ids
    if (source === 'scan') await f.scan('manual')
    else if (source === 'add') f.notify('add', 'item', ids)
    else f.select(selected)
    await setImmediate()
    assert.deepEqual(
      f.chunks.map((c) => c.length),
      [100, 100, 2],
    )
    assert.equal(f.notices.at(-1)?.text, 'progress-incomplete')
    assert.deepEqual(f.partial, [1])
  })
}

test('unreadable selections do not report ineligibility, and column retries stay bounded', async () => {
  const f = fixture()
  const item = f.add(2)
  f.state.resolve = async () => {
    throw new Error('unavailable')
  }
  f.select([item])
  await setImmediate()
  assert.deepEqual(f.partial, [0])
  assert.equal(
    f.notices.some((n) => n.text === 'progress-no-valid-items'),
    false,
  )
  assert.equal(f.column(item), '-')
  await setImmediate()
  assert.equal(f.column(item), '-')
  await setImmediate()
  assert.equal(f.chunks.length, 4)
  assert.equal(f.state.refresh, 0)
})

test('column recovery retries a transient failure and skips a view closed during the read', async () => {
  const f = fixture()
  const item = f.add(1)
  const resolve = f.state.resolve
  f.state.resolve = async () => {
    f.state.viewLoaded = false
    f.state.resolve = resolve
    throw new Error('temporary')
  }
  assert.equal(f.column(item), '-')
  await setImmediate()
  assert.equal(f.chunks.length, 2)
  assert.equal(f.state.refresh, 1)
  assert.equal(f.state.sort, 0)
  assert.match(f.column(item), /7/)
})

test('a selection waiting on a scan of the same item still performs its own update', async () => {
  const f = fixture()
  const item = f.add(1)
  const gate = Promise.withResolvers<void>()
  let calls = 0
  f.state.update = async () => {
    if (++calls === 1) await gate.promise
    return true
  }
  f.state.search = async () => [1]
  const scan = f.scan('startup')
  await setImmediate()
  f.select([item])
  await setImmediate()
  assert.equal(calls, 1)
  gate.resolve()
  await scan
  await setImmediate()
  assert.equal(calls, 2)
})

test('hooks are idempotent for startup, extra windows without panes, unload, and disable', async () => {
  const f = fixture()
  f.prefs.autoUpdate = 'never'
  f.hooks.onMainWindowLoad(f.owner)
  assert.deepEqual(f.lifecycle, [])
  await Promise.all([f.hooks.onStartup(), f.hooks.onStartup()])
  assert.deepEqual(f.lifecycle, ['locale', 'prefs', 'key', 'ftl', 'listen'])
  const reader = { ...f.owner }
  f.hooks.onMainWindowLoad(reader)
  f.hooks.onMainWindowLoad(reader)
  f.hooks.onMainWindowUnload(reader)
  f.hooks.onMainWindowUnload(reader)
  assert.deepEqual(f.lifecycle.slice(5), ['ftl', 'listen', 'unlisten'])
  assert.deepEqual(f.notices, [])
  f.hooks.onShutdown()
  f.hooks.onShutdown()
  f.hooks.onMainWindowLoad(f.owner)
  assert.equal(f.addon.data.alive, false)
  assert.equal('Plugin' in f.zotero, false)
  assert.deepEqual(f.lifecycle.slice(8), [
    'close-prefs',
    'unregister-notifier',
    'shutdown-client',
    'unregister-all',
    'unregister-theme',
    'unlisten',
  ])
  assert.deepEqual(f.errors, [])
})

test('shutdown during an update drops the rest of its batch and queued batches', async () => {
  const f = fixture()
  const saving = Promise.withResolvers<void>()
  const calls: number[] = []
  f.state.update = async (item) => {
    calls.push(item.id)
    await saving.promise
    return true
  }
  f.select([f.add(1), f.add(2)])
  f.notify('add', 'item', [f.add(3).id])
  f.select([f.add(4)])
  await setImmediate()
  const before = [...f.notices]
  f.hooks.onShutdown()
  saving.resolve()
  await setImmediate()
  assert.deepEqual(calls, [1])
  assert.equal(f.chunks.length, 1)
  assert.deepEqual(f.notices, before)
  assert.deepEqual(f.errors, [])
})

test('shutdown interrupts a real scan delay before any request or progress', { timeout: 1000 }, async () => {
  const f = fixture({ realtime: true })
  f.state.search = async () => [f.add(1).id]
  let calls = 0
  f.state.update = async () => {
    calls++
    return true
  }
  const scan = f.scan('startup')
  await setImmediate()
  assert.ok(f.items.get(1)?.loaded)
  f.hooks.onShutdown()
  await scan
  assert.equal(calls, 0)
  assert.deepEqual(f.notices, [])
  assert.deepEqual(f.errors, [])
})

test('cached placeholders recover on a single delayed read of the failed group', async () => {
  const f = fixture()
  const rows = Array.from({ length: 101 }, (_, i) => f.add(i + 1))
  const resolve = f.state.resolve
  f.state.resolve = async (ids) => {
    if (ids.length > 1) throw new Error('temporary outage')
    return resolve(ids)
  }
  for (const item of rows) assert.equal(f.column(item), '-')
  await setImmediate()
  assert.equal(f.state.refresh, 1)
  f.state.resolve = resolve
  f.runRetry()
  await setImmediate()
  assert.deepEqual(
    f.chunks.map((c) => c.length),
    [100, 100, 1, 100],
  )
  assert.equal(f.state.refresh, 2)
  assert.equal(f.state.sort, 2)
  assert.equal(f.timers.size, 0)
  assert.match(f.column(rows[0]), /7/)
})

test('a persistent column read error has a bounded retry and shutdown cancels pending recovery', async () => {
  const f = fixture()
  f.state.resolve = async () => {
    throw new Error('offline database')
  }
  const item = f.add(1)
  f.column(item)
  await setImmediate()
  f.runRetry()
  await setImmediate()
  assert.equal(f.timers.size, 0)
  assert.equal(f.column(item), '-')
  await setImmediate()
  assert.equal(f.chunks.length, 4)
  assert.equal(f.state.refresh, 0)
  f.column(f.add(2))
  await setImmediate()
  assert.equal(f.timers.size, 1)
  f.hooks.onShutdown()
  assert.equal(f.timers.size, 0)
})

test('a later render can recover a cell after the delayed read failed', async () => {
  const f = fixture()
  const item = f.add(1)
  const resolve = f.state.resolve
  f.state.resolve = async () => {
    throw new Error('database unavailable')
  }
  assert.equal(f.column(item), '-')
  await setImmediate()
  f.state.now = 30_000
  f.runRetry()
  await setImmediate()
  assert.equal(f.timers.size, 0)

  f.state.resolve = resolve
  f.state.now += 29_999
  assert.equal(f.column(item), '-')
  await setImmediate()
  assert.equal(f.chunks.length, 4)
  f.state.now++
  assert.equal(f.column(item), '-')
  assert.equal(f.column(item), '-')
  await setImmediate()
  assert.equal(f.chunks.length, 5)
  assert.equal(f.state.refresh, 1)
  assert.equal(f.state.sort, 1)
  assert.match(f.column(item), /7/)
  assert.equal(f.timers.size, 0)
})

test('offline retallies notify only the requesting window, and release the scan guard', async () => {
  const f = fixture()
  const other = { closed: false }
  f.add(1)
  f.state.search = async () => [1]
  f.io.connectivity = false
  await f.scan('startup')
  assert.equal(f.notices.length, 0)
  await f.scan('manual', other)
  assert.deepEqual(f.notices, [{ owner: other, text: 'progress-retally-offline' }])
  f.io.connectivity = true
  f.io.offline = true
  await f.scan('manual')
  assert.equal(f.notices.at(-1)?.text, 'progress-retally-offline')
  f.io.offline = false
  await f.scan('manual')
  assert.equal(f.notices.at(-1)?.text, 'progress-items-updated')
})
