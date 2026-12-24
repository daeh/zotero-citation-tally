/**
 * Add the last compatible Zotero 7 through 10 releases to the scaffold-generated
 * `update.json` or `update-beta.json`.
 *
 * These entries must stay identical to `LEGACY_UPDATE_ENTRIES` in
 * `scripts/release_simple.py`; `scripts/test_release_simple.py` asserts the parity.
 */

import console from 'node:console'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

export const LEGACY_ENTRIES = [
  {
    version: '0.0.21',
    update_link: 'https://github.com/daeh/zotero-citation-tally/releases/download/v0.0.21/citation-tally.xpi',
    update_hash:
      'sha512:842f99161cae768913109f6b48665d9854bf4c5e19651f4b3d4348ed4e3963099311771c71e8e36fc9e6d475e1dc5cc7ea05dcf00111be37d9cc8d3dba1e1b19',
    applications: { zotero: { strict_min_version: '9.999', strict_max_version: '10.*' } },
  },
  {
    version: '0.0.16',
    update_link: 'https://github.com/daeh/zotero-citation-tally/releases/download/v0.0.16/citation-tally.xpi',
    update_hash:
      'sha512:2af6f782ad5a5360ab2914c8c42c9d915f11fd65f52207930dfea1f9b48fb472008fd63accf68c8466efe5a295ac495ba54f8d969cbd8ef0e613d4cb4afb9841',
    applications: {
      zotero: { strict_min_version: '8.999', strict_max_version: '9.*' },
    },
  },
  {
    version: '0.0.12',
    update_link: 'https://github.com/daeh/zotero-citation-tally/releases/download/v0.0.12/citation-tally.xpi',
    applications: {
      zotero: { strict_min_version: '7.999', strict_max_version: '8.*' },
    },
  },
  {
    version: '0.0.11',
    update_link: 'https://github.com/daeh/zotero-citation-tally/releases/download/v0.0.11/citation-tally.xpi',
    applications: {
      zotero: { strict_min_version: '6.999', strict_max_version: '7.*' },
    },
  },
]

export function patchFeed(data, addonId, current) {
  const updates = data.addons[addonId]?.updates
  if (Object.keys(data.addons).length !== 1 || !Array.isArray(updates)) throw new Error('Invalid addon ID or updates')
  const expected = new Map([[current.version, current]])
  for (const entry of LEGACY_ENTRIES) {
    if (entry.version === current.version) {
      console.log('Skipping same-version legacy entry for local build ' + entry.version)
    } else expected.set(entry.version, entry)
  }
  const seen = new Set()
  for (const update of updates) {
    if (seen.has(update.version)) throw new Error('Duplicate version ' + update.version)
    if (!isDeepStrictEqual(update, expected.get(update.version))) throw new Error('Invalid update ' + update.version)
    seen.add(update.version)
  }
  if (!seen.has(current.version)) throw new Error('Missing current update')
  return { addons: { [addonId]: { updates: [...expected.values()] } } }
}

function patchBuiltManifests() {
  const root = resolve(import.meta.dirname, '..')
  const build = resolve(root, '.scaffold/build')
  const { version, config, homepage } = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
  const base = homepage.split('#')[0] + '/releases/download/v' + version + '/citation-tally.xpi'
  const hash = createHash('sha512')
    .update(readFileSync(resolve(build, 'citation-tally.xpi')))
    .digest('hex')
  const current = {
    version,
    update_link: base,
    update_hash: 'sha512:' + hash,
    applications: { zotero: { strict_min_version: '10.999', strict_max_version: '11.*' } },
  }
  const channels = version.includes('-') ? ['update-beta.json'] : ['update.json', 'update-beta.json']
  const feeds = channels.map((channel) => {
    const path = resolve(build, channel)
    const data = JSON.parse(readFileSync(path, 'utf8'))
    return { path, feed: patchFeed(data, config.addonID, current) }
  })
  for (const { path, feed } of feeds) writeFileSync(path, JSON.stringify(feed, null, 2) + '\n')
}

if (import.meta.main) patchBuiltManifests()
