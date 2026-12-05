import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

import * as extraField from '../src/utils/extraField.ts'
import * as identifiers from '../src/utils/identifiers.ts'
import * as ignoreStore from '../src/utils/ignoreStore.ts'
import * as temporalParse from '../src/utils/temporalParse.ts'
import * as preferenceMessages from '../src/modules/preferenceMessages.ts'
import * as titleLookup from '../src/utils/titleLookup.ts'
import * as citationTypes from '../src/modules/citationTypes.ts'
import * as ignorePolicy from '../src/modules/ignorePolicy.ts'

/** Execute the actual Zotero adapter with an in-memory item and no network or disk writes. */
function fixture() {
  const prefs: Record<string, unknown> = {
    databaseOrder: 'semanticscholar',
    semanticScholarTitleLookup: true,
    semanticScholarTitleHistory: '{}',
    ignoredItems: '{}',
  }
  const fields: Record<string, string> = { title: 'First title', extra: 'Citation Key: example' }
  const item = {
    id: 42,
    getField: (name: string) => fields[name] ?? '',
    setField: (name: string, value: string) => {
      fields[name] = value
    },
    saveTx: async () => {},
    isRegularItem: () => true,
  }
  const calls: string[] = []
  let response = { count: 8, status: 'success' }
  let onRequest = () => {}
  const modules: Record<string, unknown> = {
    '../../package.json': { version: 'test' },
    '../utils/extraField': extraField,
    '../utils/identifiers': identifiers,
    '../utils/ignoreStore': ignoreStore,
    '../utils/titleLookup': titleLookup,
    '../utils/temporalParse': temporalParse,
    '../utils/prefs': {
      getPref: (key: string) => prefs[key],
      setPref: (key: string, value: unknown) => {
        prefs[key] = value
      },
    },
    '../utils/locale': { getString: () => 'Semantic Scholar' },
    '../utils/log': { debugLog: () => {} },
    '../utils/errors': { isErrorNamed: () => false },
    './citationTypes': citationTypes,
    './ignorePolicy': ignorePolicy,
    './semanticScholarClient': {
      isSemanticScholarAvailable: () => true,
      getSemanticScholarClient: () => ({
        lookupTitleCount: async (title: string) => {
          calls.push(title)
          onRequest()
          return response
        },
      }),
    },
  }
  const exports: Record<string, any> = {}
  const source = readFileSync(new URL('../src/modules/citationTally.ts', import.meta.url), 'utf8')
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ESNext },
  }).outputText
  runInNewContext(compiled, {
    exports,
    require: (name: string) => modules[name] ?? {},
    Temporal,
    addon: { data: { alive: true } },
    ztoolkit: { log: () => {} },
  })
  const scanExports: Record<string, any> = {}
  const scanSource = readFileSync(new URL('../src/modules/citationAutoupdate.ts', import.meta.url), 'utf8')
  const scanCode = ts.transpileModule(scanSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ESNext },
  }).outputText
  runInNewContext(scanCode + '\nexports.freshness = isCitationDataOutdated;', {
    exports: scanExports,
    require: (name: string) => (name === './citationTally' ? exports : (modules[name] ?? {})),
    Temporal,
  })
  return {
    due: () => scanExports.freshness(item)[0],
    fields,
    prefs,
    calls,
    update: (automatic = false) => exports.updateItem(item, undefined, automatic),
    respond: (next: typeof response) => {
      response = next
    },
    duringRequest: (fn: () => void) => {
      onRequest = fn
    },
  }
}

test('title edit clears old count before a failed lookup and resets no-match history', async () => {
  const f = fixture()
  assert.equal(await f.update(), true)
  assert.match(f.fields.extra, /Citations: 8/)
  f.fields.title = 'Second title'
  f.respond({ count: -1, status: 'no_title_match' })
  assert.equal(await f.update(true), false)
  assert.equal(f.fields.extra, 'Citation Key: example')
  const record = titleLookup.parseTitleHistory(f.prefs.semanticScholarTitleHistory as string)['42']
  assert.equal(record.title, 'Second title')
  assert.equal(record.noMatch?.count, 1)
  await f.update(true)
  assert.equal(f.calls.length, 2, 'unchanged title is suppressed')
  await f.update(false)
  assert.equal(f.calls.length, 3, 'manual update bypasses suppression')
  f.fields.title = 'Third title'
  await f.update(true)
  assert.equal(titleLookup.parseTitleHistory(f.prefs.semanticScholarTitleHistory as string)['42'].noMatch?.count, 1)
})

test('temporary failure has no no-match penalty and an in-flight edit cannot save a count', async () => {
  const f = fixture()
  f.respond({ count: -1, status: 'transient_error' })
  await f.update(true)
  await f.update(true)
  assert.equal(f.calls.length, 2)
  assert.equal(titleLookup.parseTitleHistory(f.prefs.semanticScholarTitleHistory as string)['42'].noMatch, undefined)
  f.respond({ count: 9, status: 'success' })
  f.duringRequest(() => {
    f.fields.title = 'Edited during request'
  })
  assert.equal(await f.update(), false)
  assert.equal(f.fields.extra, 'Citation Key: example')
})

test('blank edited titles clear previous counts without sending a request', async () => {
  const f = fixture()
  await f.update()
  f.fields.title = '  '
  await f.update(true)
  assert.equal(f.calls.length, 1)
  assert.equal(f.fields.extra, 'Citation Key: example')
})

test('library freshness respects title history before consulting old stamps or identifier ignores', async () => {
  const f = fixture()
  assert.equal(f.due(), true)
  await f.update()
  assert.equal(f.due(), false)
  f.fields.title = 'New title'
  assert.equal(f.due(), true)
  f.respond({ count: -1, status: 'no_title_match' })
  await f.update(true)
  assert.equal(f.due(), false)
  f.fields.title = 'Another new title'
  assert.equal(f.due(), true)
  f.prefs.semanticScholarTitleLookup = false
  assert.equal(f.due(), false)
})

test('preferences toggle remembers its value while database tracking disables it', () => {
  const prefs: Record<string, unknown> = { databaseOrder: 'crossref', semanticScholarTitleLookup: true }
  const listeners: Record<string, () => void> = {}
  const toggle = {
    checked: false,
    disabled: false,
    addEventListener: (event: string, fn: () => void) => {
      listeners[event] = fn
    },
  }
  const input = { value: 'crossref', addEventListener: () => {} }
  const window = {
    document: {
      querySelector: (selector: string) =>
        selector.endsWith('-semanticScholarTitleLookup')
          ? toggle
          : selector.endsWith('-databaseOrderExposed')
            ? input
            : null,
    },
  }
  const modules: Record<string, unknown> = {
    '../../package.json': { config: { addonRef: 'citationtally' } },
    '../utils/prefs': {
      getPref: (key: string) => prefs[key],
      setPref: (key: string, value: unknown) => {
        prefs[key] = value
      },
    },
    './citationTypes': citationTypes,
    './preferenceMessages': preferenceMessages,
    './semanticScholarClient': { isSemanticScholarAvailable: () => true },
    './degradedNotice': { notifySemanticScholarUnavailable: () => {} },
  }
  const exports: Record<string, any> = {}
  const source = readFileSync(new URL('../src/modules/preferenceScript.ts', import.meta.url), 'utf8')
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ESNext },
  }).outputText
  runInNewContext(code, { exports, require: (name: string) => modules[name] ?? {}, addon: { data: {} } })
  exports.registerPrefsScripts(window)
  assert.equal(toggle.disabled, true)
  assert.equal(toggle.checked, true)
  input.value = 'semanticscholar'
  exports.validateDatabaseOrderUI(window)
  assert.equal(toggle.disabled, false)
  assert.equal(toggle.checked, true)
  input.value = 'invalid'
  exports.validateDatabaseOrderUI(window)
  assert.equal(toggle.disabled, false, 'invalid drafts do not change saved eligibility')
  input.value = 'crossref'
  exports.validateDatabaseOrderUI(window)
  assert.equal(toggle.disabled, true)
  assert.equal(prefs.semanticScholarTitleLookup, true)
})
