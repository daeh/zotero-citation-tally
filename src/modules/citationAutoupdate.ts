import { isErrorNamed } from '../utils/errors'
import { escapeRegExp } from '../utils/extraField'
import { parseIgnoreStore, shouldRetryIgnoredItem } from '../utils/ignoreStore'
import { getString } from '../utils/locale'
import { debugLog, debugLogLazy } from '../utils/log'
import { getPref } from '../utils/prefs'
import { parseCitationStampDate, parseDateAddedInstant } from '../utils/temporalParse'

import { Helpers, updateItem } from './citationTally'
import { effectiveDatabases } from './citationTypes'
import { notifySemanticScholarUnavailable } from './degradedNotice'
import { loadItems, work } from './items'
import { Feedback } from './progress'
import { isSemanticScholarAvailable } from './semanticScholarClient'

// Preference values outside the menu options fall back to six months.
const ALLOWED_CUTOFF_MONTHS: ReadonlySet<number> = new Set([3, 6, 12, 24])
function parseCutoffMonths(raw: string): number {
  const n = Number(raw)
  return Number.isInteger(n) && ALLOWED_CUTOFF_MONTHS.has(n) ? n : 6
}

/** Sort newest first; place missing or invalid dates last. */
function compareByDateAddedDesc(a: Zotero.Item, b: Zotero.Item): number {
  const ia = parseDateAddedInstant(a.getField('dateAdded'))
  const ib = parseDateAddedInstant(b.getField('dateAdded'))
  if (ia === null && ib === null) return 0
  if (ia === null) return 1
  if (ib === null) return -1
  return Temporal.Instant.compare(ib, ia)
}

// Check if item is ignored for any configured database
function isItemIgnoredForAutoupdate(itemId: number): boolean {
  const databaseOrder = getPref('databaseOrder') || 'crossref'
  const databases = effectiveDatabases(
    databaseOrder.split(',').map((db: string) => db.trim()),
    isSemanticScholarAvailable(),
  )
  // With no runtime-supported database, nothing is checkable for any item.
  if (databases.length === 0) {
    return true
  }

  const entries = parseIgnoreStore(getPref('ignoredItems')).entries
  return databases.every((db) => {
    const record = entries[db]?.[itemId]
    return record && !shouldRetryIgnoredItem(record, Temporal.Now.instant())
  })
}

// Operation display names (lazy-loaded to avoid startup issues)
function getOperationName(key: string): string {
  const nameMap = {
    crossref: 'database-crossref',
    inspire: 'database-inspire',
    semanticscholar: 'database-semanticscholar',
  } as const
  const fluentId = nameMap[key as keyof typeof nameMap]
  return fluentId ? getString(fluentId) : key
}

/** What kicked off a library scan. Startup runs are gated on the preference; manual runs are not. */
type UpdateTrigger = 'startup' | 'manual'

let scanning = false
const MAX_RETRIES = 3
const RETRY_DELAY = 5000

/**
 * Check if citation data is outdated based on user preferences
 * Only considers databases that aren't currently blocked by the ignored items system
 * @param item Zotero item
 * @returns true if data is outdated or missing for any checkable database
 */
function isCitationDataOutdated(item: Zotero.Item): [boolean, string] {
  const databaseOrder = getPref('databaseOrder') || 'crossref'
  const databases = effectiveDatabases(
    databaseOrder.split(',').map((db: string) => db.trim()),
    isSemanticScholarAvailable(),
  )
  // With no supported database, nothing can be outdated. This has to come before
  // the empty-`extra` return below, or such items would still get queued.
  if (databases.length === 0) {
    return [false, 'no_effective_databases']
  }

  const extra = item.getField('extra')

  // A stamp on the cutoff date still counts as current. Temporal handles the
  // month-end arithmetic.
  const cutoffDate = Temporal.Now.plainDateISO().subtract({
    months: parseCutoffMonths(getPref('autoUpdateCutoff') || '6'),
  })

  // Get item identifier to determine which databases are applicable
  const identifier = Helpers.getItemIdentifier(item)
  const titleOnly = !identifier && Helpers.titleLookupEnabled()
  if (!identifier && !titleOnly) return [false, 'no_identifier']
  if (titleOnly) {
    const record = Helpers.titleRecord(item)
    const title = item.getField('title') || ''
    if (record && record.title !== title) return [true, 'title_changed']
    if (!title.trim()) return [false, 'no_identifier']
    if (!Helpers.titleRetryDue(item)) return [false, 'title_retry_pending']
    if (!record?.matched) return [true, 'title_unmatched']
  }

  if (!extra) return [true, 'no_extra_field']

  // Check if this is an arXiv DOI (which Crossref won't have data for)
  const isArxivDoi = identifier?.type === 'doi' && identifier.id.includes('arXiv')

  // Get ignored items data to filter out blocked databases
  const ignoredItemsData = parseIgnoreStore(getPref('ignoredItems')).entries

  const itemKey = item.id.toString()
  const reasons: string[] = []
  let hasAnyCheckableOutdatedData = false
  let checkableDatabases = 0

  // Helper function to check if database is applicable for this item
  function isDatabaseApplicable(database: string, identifierType: string, isArxivDoi: boolean): boolean {
    if (database === 'crossref') {
      // Crossref only works with regular DOIs, not arXiv DOIs
      return identifierType === 'doi' && !isArxivDoi
    }
    if (database === 'semanticscholar') {
      // Semantic Scholar works with DOI, arXiv, and arXiv DOIs
      return identifierType === 'doi' || identifierType === 'arxiv'
    }
    if (database === 'inspire') {
      // INSPIRE works with DOI, arXiv, and arXiv DOIs
      return identifierType === 'doi' || identifierType === 'arxiv'
    }
    return false
  }

  // Check each database individually
  for (const database of databases) {
    // Skip databases that don't support this identifier type
    if (titleOnly ? database !== 'semanticscholar' : !isDatabaseApplicable(database, identifier!.type, isArxivDoi)) {
      if (isArxivDoi) {
        reasons.push(`${database}_not_applicable_for_arxiv_doi`)
      } else {
        reasons.push(`${database}_not_applicable_for_${identifier?.type}`)
      }
      continue
    }

    // Skip if this database is currently blocked for this item
    if (!titleOnly && ignoredItemsData[database]?.[itemKey]) {
      const itemData = ignoredItemsData[database][itemKey]
      const shouldRetry = shouldRetryIgnoredItem(itemData, Temporal.Now.instant())
      if (!shouldRetry) {
        reasons.push(`${database}_blocked_until_retry`)
        continue
      } else {
        reasons.push(`${database}_retry_eligible`)
      }
    }

    checkableDatabases++

    // Look for citation data for this specific database
    const dbTitle = getOperationName(database)
    // Escaped: display names come from FTL, so a translator using `(`, `.`,
    // or `+` would otherwise change what this matches, or throw.
    const patt_date = new RegExp(
      `^Citations: *\\d+ *\\(${escapeRegExp(dbTitle)}\\) *\\[(\\d{4}-\\d{1,2}-\\d{1,2})\\]`,
      'i',
    )

    const lines = extra.split('\n')
    let found = false

    for (const line of lines) {
      const match = patt_date.exec(line)
      if (match) {
        const citationDate = parseCitationStampDate(match[1])
        if (citationDate === null) {
          // Retry malformed stored dates instead of leaving the item blocked.
          reasons.push(`${database}_malformed_${match[1]}`)
          hasAnyCheckableOutdatedData = true
        } else {
          const daysDiff = Math.floor(Temporal.Now.plainDateISO().since(citationDate).total({ unit: 'day' }))
          if (Temporal.PlainDate.compare(citationDate, cutoffDate) < 0) {
            reasons.push(`${database}_outdated_${match[1]}_${daysDiff}days`)
            hasAnyCheckableOutdatedData = true
          } else {
            reasons.push(`${database}_recent_${match[1]}_${daysDiff}days`)
          }
        }
        found = true
        break
      }
    }

    if (!found) {
      reasons.push(`${database}_no_data`)
      hasAnyCheckableOutdatedData = true
    }
  }

  if (checkableDatabases === 0) {
    return [false, 'no_applicable_databases']
  }

  const finalReason = reasons.join('|')
  return [hasAnyCheckableOutdatedData, finalReason]
}

/**
 * Get items that need citation updates from local library only
 * @returns Array of items that need updates, sorted by date added (newest first)
 */
async function getItemsNeedingUpdate() {
  // `libraryID` is read-only on the instance; the constructor is the supported
  // way to set it (`Zotero.Search` passes `name` and `libraryID` through
  // `assignProps`). The previous `s.libraryID = ...` needed a `@ts-ignore`
  // whose comment misattributed the error to `userLibraryID` being untyped.
  const s = new Zotero.Search({ libraryID: Zotero.Libraries.userLibraryID })

  s.addCondition('deleted', 'false', '')
  s.addCondition('itemType', 'isNot', 'attachment')
  s.addCondition('itemType', 'isNot', 'note')

  const itemIds = await s.search()
  const { items: allItems, incomplete } = await loadItems(itemIds)
  if (!addon.data.alive) return { items: [], incomplete }

  debugLog(`Auto update debug: Found ${allItems.length} total library items`)

  const itemsNeedingUpdate: Zotero.Item[] = []
  const debugReasons: {
    id: number
    title: string
    identifier: ReturnType<typeof Helpers.getItemIdentifier>
    extra: string
    reason: string
  }[] = []
  let regularItemCount = 0
  let itemsWithIdentifierCount = 0
  let ignoredItemCount = 0
  let outdatedItemCount = 0

  for (const item of allItems) {
    if (!item.isRegularItem()) {
      continue
    }
    regularItemCount++

    // Include identifier-free items only when title lookup is enabled.
    const identifier = Helpers.getItemIdentifier(item)
    if (!identifier && !Helpers.titleLookupEnabled()) {
      continue
    }
    if (identifier) itemsWithIdentifierCount++

    // Skip items that are ignored for autoupdate (respects time-based retry logic)
    if (identifier && isItemIgnoredForAutoupdate(item.id)) {
      ignoredItemCount++
      continue
    }

    const [isOutdated, reason] = isCitationDataOutdated(item)
    if (isOutdated) {
      const title = item.getField('title') || 'No title'
      const extra = item.getField('extra') || 'No extra field'

      debugReasons.push({
        id: item.id,
        title: title.substring(0, 60),
        identifier,
        extra: extra.substring(0, 100),
        reason,
      })

      itemsNeedingUpdate.push(item)
      outdatedItemCount++
    }
  }

  debugLog('Auto update debug: Item filtering summary:')
  debugLog(`  - Total items: ${allItems.length}`)
  debugLog(`  - Regular items: ${regularItemCount}`)
  debugLog(`  - Items with identifier: ${itemsWithIdentifierCount}`)
  debugLog(`  - Items ignored: ${ignoredItemCount}`)
  debugLog(`  - Items outdated: ${outdatedItemCount}`)
  debugLog(`  - Final items needing update: ${itemsNeedingUpdate.length}`)

  // Lazy: this serialized the whole scan -- item ids, titles, identifiers, and
  // Extra-field excerpts -- on every library scan, whether or not anyone was
  // reading the log.
  debugLogLazy(() => ['Citation debug - autoupdate selection:', JSON.stringify(debugReasons, null, 2)])

  // Sort by date added (newest first)
  itemsNeedingUpdate.sort(compareByDateAddedDesc)

  return { items: Helpers.orderTitleItems(itemsNeedingUpdate, Helpers.getDatabasePrefArray()), incomplete }
}

function offline() {
  return Services.io.offline || !Services.io.connectivity
}

function stillDue(item: Zotero.Item) {
  return (!Helpers.getItemIdentifier(item) || !isItemIgnoredForAutoupdate(item.id)) && isCitationDataOutdated(item)[0]
}

/** Startup and Tools share a reservation from discovery through the last save. */
export function startAutomaticUpdate(
  trigger: UpdateTrigger = 'startup',
  owner: Window | null = Zotero.getMainWindow(),
) {
  if (!addon.data.alive || (trigger === 'startup' && getPref('autoUpdate') !== 'startup')) return
  if (scanning) {
    if (trigger === 'manual') new Feedback(owner).message(getString('progress-retally-running'))
    return
  }
  scanning = true
  if (trigger === 'manual') notifySemanticScholarUnavailable(owner)
  return runScan(trigger, new Feedback(owner))
}

async function runScan(trigger: UpdateTrigger, ui: Feedback) {
  let completed = false
  try {
    const { items, incomplete } = await getItemsNeedingUpdate()
    if (!addon.data.alive) return
    const manual = trigger === 'manual'
    if (!items.length && !incomplete) return
    if (offline()) {
      if (manual) {
        ui.message(getString('progress-retally-offline'), 'fail')
        completed = true
      }
      return
    }
    if (!items.length) {
      ui.incomplete(0)
      completed = true
      return
    }
    await work.sleep(3000)
    work.check()
    const total = items.length
    const addonName = addon.data.config.addonName
    ui.open(
      getString('auto-update-updating-outdated', { args: { count: total } }),
      manual ? addonName : getString('auto-update-title', { args: { addonName } }),
    )
    let updated = 0
    let retries = 0
    for (const [index, item] of items.entries()) {
      work.check()
      const percent = Math.round((index / total) * 100)
      while (offline()) {
        if (++retries >= MAX_RETRIES) {
          ui.message(getString('progress-offline'), 'fail')
          completed = true
          return
        }
        ui.update(getString('auto-update-connection-retry', { args: { current: retries, max: MAX_RETRIES } }), percent)
        await work.sleep(RETRY_DELAY)
        work.check()
      }
      ui.update(getString('auto-update-updating-item', { args: { current: index + 1, total } }), percent)
      if (await updateItem(item, undefined, true, stillDue)) updated++
      await work.sleep(100)
    }
    work.check()
    if (incomplete) ui.incomplete(updated)
    else
      ui.message(
        manual
          ? getString('progress-items-updated', { args: { count: updated } })
          : getString('auto-update-completed', { args: { updated, total } }),
        'success',
      )
    completed = true
  } catch (error) {
    if (!isErrorNamed(error, 'AbortError')) Zotero.debug('Citation Tally: scan failed: ' + String(error))
  } finally {
    scanning = false
    if (!completed) ui.close()
  }
}
