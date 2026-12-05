import assert from 'node:assert/strict'
import { test } from 'node:test'
import { deferTitleItems, parseTitleHistory, serializeTitleHistory, titleRetryDue } from '../src/utils/titleLookup.ts'
import { stripCitationLines } from '../src/utils/extraField.ts'

test('title records survive serialization and corrupt siblings fail open', () => {
  const record = { title: 'Exact Title ', matched: false, noMatch: { count: 2, lastChecked: '2026-01-01T00:00:00Z' } }
  assert.deepEqual(parseTitleHistory(serializeTitleHistory({ '1': record })), { '1': record })
  assert.deepEqual(parseTitleHistory('{broken'), {})
  assert.deepEqual(parseTitleHistory(JSON.stringify({ version: 1, entries: { '1': record, '2': null } })), {
    '1': record,
  })
})

test('only identical titles use the existing no-match retry ladder', () => {
  const now = Temporal.Instant.from('2026-01-02T00:00:00Z')
  const record = { title: 'Title', matched: false, noMatch: { count: 1, lastChecked: '2026-01-01T00:00:00Z' } }
  assert.equal(titleRetryDue(record, 'Title', now), false)
  for (const title of ['title', 'Title ', 'Other']) assert.equal(titleRetryDue(record, title, now), true)
  assert.equal(titleRetryDue(record, 'Title', Temporal.Instant.from('2026-01-09T00:00:00Z')), true)
  assert.equal(titleRetryDue({ title: 'Title', matched: false }, 'Title', now), true)
})

test('title-only items follow all other items, preserving group order', () => {
  assert.deepEqual(
    deferTitleItems(['t1', 'i1', 't2', 'i2'], (x) => x.startsWith('t')),
    ['i1', 'i2', 't1', 't2'],
  )
})

test('removing Semantic Scholar stamps preserves other providers including legacy formats', () => {
  const keep = [
    '4 citations (Crossref/DOI) [2025-01-02]',
    '3 citations (Inspire/arXiv) [2025-01-02]',
    'Citations: 5 (Crossref) [2026-01-02]',
    'Citation Key: example',
    'A note',
  ]
  const remove = ['7 citations (Semantic Scholar/arXiv) [2025-01-02]', 'Citations: 0 (Semantic Scholar) [2026-01-02]']
  assert.deepEqual(stripCitationLines([...keep, ...remove], ['Semantic Scholar']), { kept: keep, removed: remove })
})
