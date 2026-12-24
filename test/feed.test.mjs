import assert from 'node:assert/strict'
import { test } from 'node:test'

import { LEGACY_ENTRIES, patchFeed } from '../utils/patch-update-json.mjs'

for (const version of ['0.0.21', '0.0.22', '0.0.22-beta.1']) {
  test(`patching ${version} twice produces exactly one entry per version`, () => {
    const entry = { version, applications: { zotero: { strict_max_version: '11.*' } } }
    const data = { addons: { plugin: { updates: [entry] } } }
    const feed = patchFeed(data, 'plugin', entry)
    assert.deepEqual(feed.addons.plugin.updates, [entry, ...LEGACY_ENTRIES.filter((x) => x.version !== version)])
    assert.deepEqual(patchFeed(feed, 'plugin', entry), feed)
    assert.throws(() => patchFeed(feed, 'wrong', entry), /addon ID/)
    feed.addons.plugin.updates.push(entry)
    assert.throws(() => patchFeed(feed, 'plugin', entry), /Duplicate/)
  })
}
