import { shouldRetryIgnoredItem } from './ignoreStore.ts'

import type { IgnoreRecord } from './ignoreStore.ts'

export interface TitleLookupRecord {
  title: string
  matched: boolean
  noMatch?: IgnoreRecord
}
export type TitleHistory = Record<string, TitleLookupRecord>

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Corrupt records fail open without discarding valid siblings. */
export function parseTitleHistory(raw: string | undefined): TitleHistory {
  try {
    const parsed: unknown = JSON.parse(raw ?? '{}')
    if (!isObject(parsed) || parsed.version !== 1 || !isObject(parsed.entries)) return {}
    const entries: TitleHistory = {}
    for (const [id, value] of Object.entries(parsed.entries)) {
      const r = value as Partial<TitleLookupRecord> | null
      if (!r || typeof r.title !== 'string' || typeof r.matched !== 'boolean') continue
      if (
        r.noMatch !== undefined &&
        (!Number.isSafeInteger(r.noMatch?.count) || r.noMatch.count < 1 || typeof r.noMatch.lastChecked !== 'string')
      )
        continue
      entries[id] = { title: r.title, matched: r.matched, ...(r.noMatch ? { noMatch: r.noMatch } : {}) }
    }
    return entries
  } catch {
    return {}
  }
}

export function serializeTitleHistory(entries: TitleHistory): string {
  return JSON.stringify({ version: 1, entries })
}

export function titleRetryDue(record: TitleLookupRecord | undefined, title: string, now: Temporal.Instant): boolean {
  return !record || record.title !== title || !record.noMatch || shouldRetryIgnoredItem(record.noMatch, now)
}

/** Stable partition: existing order within each group is preserved. */
export function deferTitleItems<T>(items: readonly T[], isTitleOnly: (item: T) => boolean): T[] {
  return [...items.filter((item) => !isTitleOnly(item)), ...items.filter(isTitleOnly)]
}
