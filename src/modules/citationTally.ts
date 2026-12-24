import { version } from '../../package.json'
import { fetchWithDeadline } from '../utils/abort'
import { describeUpdateError, isErrorNamed } from '../utils/errors'
import {
  CITATION_KEY_PATTERN,
  escapeRegExp,
  formatCitationLine,
  insertBeforeMatch,
  stripCitationLines,
} from '../utils/extraField'
import { classifyHttpStatus, classifyThrown, parseCitationCount } from '../utils/httpOutcome'
import {
  encodeIdentifierPath,
  extractArxivId,
  extractArxivIdFromUrl,
  normalizeDoi,
  stripArxivVersion,
} from '../utils/identifiers'
import {
  IGNORE_STORE_VERSION,
  parseIgnoreStore,
  serializeIgnoreStore,
  shouldRetryIgnoredItem,
} from '../utils/ignoreStore'
import { getLocaleID, getString } from '../utils/locale'
import { debugLog } from '../utils/log'
import { reserveSlot } from '../utils/pacing'
import { getPref, setPref } from '../utils/prefs'
import { deferTitleItems, parseTitleHistory, serializeTitleHistory, titleRetryDue } from '../utils/titleLookup'

import { effectiveDatabases, semanticScholarUnavailableResult } from './citationTypes'
import { notifySemanticScholarUnavailable } from './degradedNotice'
import { getIgnorePolicy } from './ignorePolicy'
import { chunks, eligible, itemIDs, loadItems, work } from './items'
import { Feedback } from './progress'
import { getSemanticScholarClient, isSemanticScholarAvailable } from './semanticScholarClient'

import type { IgnoreEntries, IgnoreRecord } from '../utils/ignoreStore'
import type { ItemIdentifier, LookupResult, LookupStatus } from './citationTypes'

// Semantic Scholar uses its own scheduler and has no entry in this millisecond table.
const DEFAULT_RATE_LIMITS: Record<string, number> = {
  crossref: 1000,
  inspire: 1000,
}

const MAX_RATE_LIMIT_MULTIPLIER = 10

/** Deadline for a single Crossref or INSPIRE request. */
const REQUEST_TIMEOUT_MS = 20_000

/**
 * Identifies the client to Crossref and INSPIRE, matching the Semantic Scholar
 * client's format. Crossref routes requests carrying a contact address into its
 * "polite pool", which is better resourced than the anonymous one; the project
 * URL serves as that contact.
 */
const USER_AGENT = `Citation-Tally/${version} (+https://github.com/daeh/zotero-citation-tally; mailto:dev@daeh.info)`

/** Headers every provider request sends. */
const REQUEST_HEADERS: Readonly<Record<string, string>> = { 'User-Agent': USER_AGENT }

/**
 * Floors on request spacing, in milliseconds.
 *
 * `rateLimits` is a user-editable JSON pref, so a value below the provider's
 * documented limit is clamped rather than honored. INSPIRE documents 15
 * requests per 5 seconds, and asks for at least a 5s pause after a 429 -- the
 * adaptive multiplier alone could retry sooner than that.
 */
const MIN_RATE_LIMITS: Record<string, number> = {
  crossref: 1000,
  inspire: 350,
}

/** Minimum backoff after a 429, per provider. */
const MIN_BACKOFF_AFTER_429_MS: Record<string, number> = {
  inspire: 5000,
}

async function lookupFetch(url: string, init?: RequestInit) {
  work.check()
  const result = await fetchWithDeadline(
    url,
    init,
    {
      timeoutMs: REQUEST_TIMEOUT_MS,
      fetchImpl: addon.api.testing?.fetch,
      scope: work,
      canAbort: isSemanticScholarAvailable(),
    },
    async (response) => {
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined)
        return { ok: false as const, status: response.status }
      }
      const body: unknown = await response.json()
      return { ok: true as const, status: response.status, body }
    },
  )
  work.check()
  return result
}

/** Process-wide item-notifier registration. */
let notifierID: string | null = null

// Adaptive rate limiting state
class RateLimitManager {
  private static multipliers: Record<string, number> = {}
  /** Earliest monotonic time the next request to each service may depart. */
  private static nextAvailable: Record<string, number | undefined> = {}

  static getDelay(database: string): number {
    const baseLimits = getPref('rateLimits')
    let baseDelay: number

    if (baseLimits && typeof baseLimits === 'string') {
      try {
        const parsed = JSON.parse(baseLimits) as Record<string, number>
        baseDelay = parsed[database] || DEFAULT_RATE_LIMITS[database] || 1000
      } catch {
        baseDelay = DEFAULT_RATE_LIMITS[database] || 1000
      }
    } else {
      baseDelay = DEFAULT_RATE_LIMITS[database] || 1000
    }

    const multiplier = this.multipliers[database] || 1
    // A user-set `rateLimits` value below the provider's documented limit is
    // clamped, not honored.
    const floor = MIN_RATE_LIMITS[database] ?? 0
    return Math.max(baseDelay * multiplier, floor)
  }

  static handleRateLimit(database: string): void {
    const currentMultiplier = this.multipliers[database] || 1
    const newMultiplier = Math.min(currentMultiplier * 1.5, MAX_RATE_LIMIT_MULTIPLIER)
    this.multipliers[database] = newMultiplier

    // Some providers document a minimum pause after a 429 that the multiplier
    // alone would not reach. Push the next departure out to satisfy it.
    const minPause = MIN_BACKOFF_AFTER_429_MS[database]
    if (minPause !== undefined) {
      const now = performance ? performance.now() : Temporal.Now.instant().epochMilliseconds
      const current = this.nextAvailable[database] ?? now
      this.nextAvailable[database] = Math.max(current, now + minPause)
    }

    ztoolkit.log(`Rate limit detected for ${database}: increasing multiplier to ${newMultiplier.toFixed(1)}x`)
  }

  static handleSuccess(database: string): void {
    const currentMultiplier = this.multipliers[database] || 1
    if (currentMultiplier > 1) {
      // Gradually decrease multiplier on success
      const newMultiplier = Math.max(currentMultiplier * 0.9, 1)
      this.multipliers[database] = newMultiplier

      if (newMultiplier < currentMultiplier) {
        ztoolkit.log(`Success for ${database}: decreasing multiplier to ${newMultiplier.toFixed(1)}x`)
      }
    }
  }

  static async waitForRateLimit(database: string): Promise<void> {
    work.check()
    const delay = this.getDelay(database)
    // A separate sentinel avoids delaying the first request when the monotonic clock is near zero.
    const monotonicNow = () => (performance ? performance.now() : Temporal.Now.instant().epochMilliseconds)

    // The slot is reserved *before* awaiting. Reading a timestamp, sleeping,
    // then writing it let two concurrent callers observe the same value and
    // depart together -- which the manual and automatic queues can both do.
    const { waitMs, nextAvailableMs } = reserveSlot(this.nextAvailable[database], monotonicNow(), delay)
    this.nextAvailable[database] = nextAvailableMs

    if (waitMs > 0) {
      debugLog(`Rate limiting ${database}: waiting ${waitMs}ms (${this.multipliers[database] || 1}x multiplier)`)
      await work.sleep(waitMs)
    }
  }
}

// Citation source operations

// Ignored items tracking. The on-disk shape, its migration, and the retry rule
// all live in `utils/ignoreStore`, shared with `citationAutoupdate`.
class IgnoredItemsManager {
  private static memoryCache = new Map<number, { databases: string[] }>() // Session-only cache for no_identifier

  private static loadPersistentData(): IgnoreEntries {
    return parseIgnoreStore(getPref('ignoredItems')).entries
  }

  private static savePersistentData(entries: IgnoreEntries): void {
    setPref('ignoredItems', serializeIgnoreStore({ version: IGNORE_STORE_VERSION, entries }))
  }

  private static shouldRetryItem(record: IgnoreRecord): boolean {
    return shouldRetryIgnoredItem(record, Temporal.Now.instant())
  }

  static markAsIgnored(
    itemId: number,
    database: string,
    // `api_error` used to be accepted here and written persistently. It no
    // longer reaches this call (see `getIgnorePolicy`), so it is gone from the
    // type rather than left as a dead branch.
    reason: 'not_found' | 'no_identifier',
    persistent = true,
  ): void {
    if (reason === 'no_identifier') {
      // Store in memory cache only for missing identifiers
      const memoryInfo = this.memoryCache.get(itemId) || { databases: [] }
      if (!memoryInfo.databases.includes(database)) {
        memoryInfo.databases.push(database)
      }
      this.memoryCache.set(itemId, memoryInfo)
      return
    }

    // Only an authoritative not-found is stored persistently.
    if (persistent && reason === 'not_found') {
      const data = this.loadPersistentData()
      const itemKey = itemId.toString()

      // Initialize database if not exists
      if (!data[database]) {
        data[database] = {}
      }

      // Initialize or update item data
      if (!data[database][itemKey]) {
        data[database][itemKey] = {
          count: 1,
          lastChecked: Temporal.Now.instant().toString({ smallestUnit: 'millisecond' }),
        }
      } else {
        data[database][itemKey].count++
        data[database][itemKey].lastChecked = Temporal.Now.instant().toString({ smallestUnit: 'millisecond' })
      }

      this.savePersistentData(data)
    }
  }

  static isIgnored(itemId: number, database: string, autoUpdateOnly = false): boolean {
    // If this is manual update, never skip
    if (!autoUpdateOnly) {
      return false
    }

    // Check memory cache first (for no_identifier items)
    if (this.memoryCache.has(itemId)) {
      return this.memoryCache.get(itemId)!.databases.includes(database)
    }

    // Check persistent storage for not_found items
    const data = this.loadPersistentData()
    const itemKey = itemId.toString()

    if (data[database]?.[itemKey]) {
      const itemData = data[database][itemKey]
      // Check if enough time has passed to retry based on failure count
      return !this.shouldRetryItem(itemData)
    }

    return false
  }

  static clearIgnoredItem(itemId: number, database?: string): void {
    // Clear from memory cache
    if (database) {
      const memoryInfo = this.memoryCache.get(itemId)
      if (memoryInfo) {
        memoryInfo.databases = memoryInfo.databases.filter((db) => db !== database)
        if (memoryInfo.databases.length === 0) {
          this.memoryCache.delete(itemId)
        }
      }
    } else {
      this.memoryCache.delete(itemId)
    }

    // Clear from persistent storage
    const data = this.loadPersistentData()
    const itemKey = itemId.toString()

    if (database) {
      // Clear specific database-item combination
      if (data[database]?.[itemKey]) {
        delete data[database][itemKey]
        // Clean up empty database objects
        if (Object.keys(data[database]).length === 0) {
          delete data[database]
        }
        this.savePersistentData(data)
      }
    } else {
      // Clear item from all databases
      let modified = false
      for (const dbKey of Object.keys(data)) {
        if (data[dbKey][itemKey]) {
          delete data[dbKey][itemKey]
          modified = true
          // Clean up empty database objects
          if (Object.keys(data[dbKey]).length === 0) {
            delete data[dbKey]
          }
        }
      }
      if (modified) {
        this.savePersistentData(data)
      }
    }
  }

  static async cleanupNonExistentItems() {
    const ids = itemIDs([
      ...Object.keys(parseTitleHistory(getPref('semanticScholarTitleHistory'))),
      ...Object.values(this.loadPersistentData()).flatMap((entries) => Object.keys(entries)),
    ])
    const candidates = new Map<number, Zotero.Item | undefined>()
    for (const group of chunks(ids)) {
      if (!addon.data.alive) return
      try {
        const known = group.filter((id) => {
          if (Zotero.Items.exists(id)) return true
          candidates.set(id, undefined)
          return false
        })
        if (!known.length) continue
        for (const item of await Zotero.Items.getAsync(known)) {
          if (item.deleted) candidates.set(item.id, item)
        }
      } catch (error) {
        Zotero.debug('Citation Tally: retained uncertain history: ' + String(error))
      }
    }
    if (!addon.data.alive || !candidates.size) return

    // No awaits between reading the live stores and committing the deletions.
    const history = parseTitleHistory(getPref('semanticScholarTitleHistory'))
    const data = this.loadPersistentData()
    let changedTitles = false
    let changedIgnore = false
    for (const [id, item] of candidates) {
      if (Zotero.Items.exists(id) && !item?.deleted) continue
      if (history[id]) {
        delete history[id]
        changedTitles = true
      }
      for (const [db, entries] of Object.entries(data)) {
        if (!entries[id]) continue
        delete entries[id]
        if (!Object.keys(entries).length) delete data[db]
        changedIgnore = true
      }
    }
    if (changedTitles) setPref('semanticScholarTitleHistory', serializeTitleHistory(history))
    if (changedIgnore && addon.data.alive) this.savePersistentData(data)
  }
}

const DAY_MS = 86_400_000
let cleanupTimer: ReturnType<typeof setTimeout> | undefined

function scheduleMonthlyCleanup(deadline = Date.now() + 5000) {
  cancelMonthlyCleanup()
  if (!addon.data.alive) return
  // A 30-day interval overflows Gecko's signed 32-bit timer delay.
  cleanupTimer = setTimeout(
    () => {
      if (!addon.data.alive) return
      if (Date.now() < deadline) return scheduleMonthlyCleanup(deadline)
      void IgnoredItemsManager.cleanupNonExistentItems()
        .catch((error) => Zotero.debug(String(error)))
        .finally(() => scheduleMonthlyCleanup(Date.now() + 30 * DAY_MS))
    },
    Math.max(0, Math.min(deadline - Date.now(), DAY_MS)),
  )
}

function cancelMonthlyCleanup() {
  clearTimeout(cleanupTimer)
  cleanupTimer = undefined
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

// Database colors for dark theme (default)
const databaseColorsDark: Record<string, string> = {
  crossref: '#1a73e8', // Blue
  inspire: '#0f9d58', // Green
  semanticscholar: '#ea4335', // Red
}

// Database colors for light theme (higher contrast)
const databaseColorsLight: Record<string, string> = {
  crossref: '#000000', // Black
  inspire: '#0f9d58', // Green
  semanticscholar: '#cc0000', // Red
}

/**
 * Refresh the items tree to update column colors
 */
function refreshItemsTree(): void {
  try {
    // Refresh all item tree columns to pick up new colors
    Zotero.ItemTreeManager.refreshColumns()
    debugLog('Refreshed columns')
  } catch (e) {
    ztoolkit.log(`Failed to refresh columns: ${String(e)}`)
  }
}

// Process-wide observer ids. Registered once, not once per window.
let colorPrefObserverId: symbol | null = null

/**
 * Per-window system-theme listeners.
 *
 * The `change` callback used to be an anonymous function on a
 * `MediaQueryList` from `Zotero.getMainWindow()`, stored in a single module
 * global. With two windows the second registration overwrote the first, and the
 * listener could never be removed because nothing held a reference to it. The
 * teardown comment claimed the window's own closure handled it, which is only
 * true for the window that closes.
 */
const windowThemeListeners = new Map<Window, { mql: MediaQueryList; onChange: () => void }>()

/**
 * Register the process-wide preference observers. Idempotent, so a second call
 * cannot orphan the first registration's ids.
 */
function registerThemeObservers(): void {
  try {
    colorPrefObserverId ??= Zotero.Prefs.registerObserver(
      `${addon.data.config.prefsPrefix}.useColors`,
      () => {
        debugLog('Plugin color preference changed')
        refreshItemsTree()
      },
      true,
    )

    debugLog('Theme and color observers registered')
  } catch (e) {
    ztoolkit.log(`Failed to register theme observers: ${String(e)}`)
  }
}

/** Unregister the process-wide preference observers, and every window listener. */
function unregisterThemeObservers(): void {
  try {
    if (colorPrefObserverId) {
      Zotero.Prefs.unregisterObserver(colorPrefObserverId)
      colorPrefObserverId = null
    }
    for (const win of [...windowThemeListeners.keys()]) {
      unregisterWindowThemeListener(win)
    }
    debugLog('Theme observers unregistered')
  } catch (e) {
    ztoolkit.log(`Failed to unregister theme observers: ${String(e)}`)
  }
}

/** Start listening for system theme changes in one window. */
function registerWindowThemeListener(win: Window): void {
  try {
    if (windowThemeListeners.has(win) || typeof win.matchMedia !== 'function') return
    const mql = win.matchMedia('(prefers-color-scheme: dark)')
    if (!mql) return
    // Named, and retained per window, so it can actually be removed.
    const onChange = () => {
      debugLog('System theme changed')
      refreshItemsTree()
    }
    mql.addEventListener('change', onChange)
    windowThemeListeners.set(win, { mql, onChange })
  } catch (e) {
    ztoolkit.log(`Failed to register window theme listener: ${String(e)}`)
  }
}

/** Stop listening in one window, leaving any other window untouched. */
function unregisterWindowThemeListener(win: Window): void {
  const entry = windowThemeListeners.get(win)
  if (!entry) return
  windowThemeListeners.delete(win)
  try {
    entry.mql.removeEventListener('change', entry.onChange)
  } catch (e) {
    ztoolkit.log(`Failed to remove window theme listener: ${String(e)}`)
  }
}

class Helpers {
  static titleLookupEnabled(): boolean {
    return (
      getPref('semanticScholarTitleLookup') === true &&
      this.getDatabasePrefArray().includes('semanticscholar') &&
      isSemanticScholarAvailable()
    )
  }

  static titleRecord(item: Zotero.Item) {
    return parseTitleHistory(getPref('semanticScholarTitleHistory'))[String(item.id)]
  }

  static titleRetryDue(item: Zotero.Item): boolean {
    return titleRetryDue(this.titleRecord(item), item.getField('title') || '', Temporal.Now.instant())
  }

  static orderTitleItems(items: Zotero.Item[], databases: string[]): Zotero.Item[] {
    return this.titleLookupEnabled() && databases.includes('semanticscholar')
      ? deferTitleItems(items, (item) => this.getAllItemIdentifiers(item).length === 0)
      : items
  }

  /**
   * Get all possible identifiers from item (for fallback when primary fails)
   * @param item Zotero item
   * @returns Array of objects with type and id, ordered by preference
   */
  static getAllItemIdentifiers(item: Zotero.Item): ItemIdentifier[] {
    const identifiers: ItemIdentifier[] = []

    // Check DOI field first (highest priority). Normalization strips `doi:`
    // prefixes and resolver URLs that users paste into the field, and rejects
    // values that are not DOIs at all -- previously the raw field content went
    // straight into a provider URL.
    const doi = normalizeDoi(item.getField('DOI') || '')
    if (doi) {
      identifiers.push({ type: 'doi', id: doi, source: 'DOI' })
    }

    // arXiv IDs appear in several fields, in no consistent format. The order
    // here is the documented resolution order (see README).
    const pushArxiv = (raw: string | undefined, source: string, extract: (text: string) => string | null): void => {
      if (!raw) return
      const id = extract(raw)
      if (id) {
        identifiers.push({ type: 'arxiv', id, source })
      }
    }

    pushArxiv(item.getField('archiveID'), 'archiveID', extractArxivId)
    pushArxiv(item.getField('reportNumber'), 'reportNumber', extractArxivId)
    pushArxiv(item.getField('extra'), 'extra', extractArxivId)
    pushArxiv(item.getField('url'), 'url', extractArxivIdFromUrl)
    pushArxiv(item.getField('callNumber'), 'callNumber', extractArxivId)

    return identifiers
  }

  /**
   * Get DOI or arXiv ID from item
   * @param item Zotero item
   * @returns Object with type and id, or null if neither found
   */
  static getItemIdentifier(item: Zotero.Item): ItemIdentifier | null {
    const identifiers = this.getAllItemIdentifiers(item)
    return identifiers.length > 0 ? identifiers[0] : null
  }

  static getDatabasePrefArray(): string[] {
    const databaseOrder = getPref('databaseOrder') || 'crossref'
    const databaseArray = databaseOrder.split(',').map((db: string) => db.trim())
    if (databaseArray.length === 0) {
      debugLog('Citation debug - No databases configured in preferences')
    }
    return databaseArray
  }

  static getDatabaseArray(operations?: string[] | string): string[] {
    let configured: string[]
    if (operations === undefined) {
      configured = Helpers.getDatabasePrefArray()
    } else if (typeof operations === 'string') {
      configured = operations.split(',').map((db: string) => db.trim())
    } else if (Array.isArray(operations)) {
      configured = operations.map((db: string) => db.trim())
    } else {
      debugLog('Citation debug - No databases found')
      return []
    }
    // Drop databases this runtime can't support (see effectiveDatabases).
    return effectiveDatabases(configured, isSemanticScholarAvailable())
  }
}
interface CountInfo {
  title: string // Database tag (e.g., 'crossref')
  count: number // Citation count
}
type CountArray = CountInfo[]

class Core {
  /**
   * Store citation count in the Extra field
   * @param item Zotero item
   * @param tag Citation source tag
   * @param count Citation count number
   */
  static async setCitationCount(item: Zotero.Item, data: CountArray) {
    let extra = item.getField('extra')
    if (!extra) {
      extra = ''
    }

    debugLog('Citation debug - Setting citation count for item:', item.id, 'count:', data)
    debugLog('Citation debug - Original Extra field:', extra)

    const extras = extra.split('\n')

    const dbTitles: string[] = data.map((d) => d.title.trim())

    const { kept: filteredExtras, removed } = stripCitationLines(extras, dbTitles)
    for (const line of removed) {
      debugLog('Citation debug - Removing old entry:', line)
    }

    // Citation stamps are stored as YYYY-MM-DD and parsed by citationAutoupdate.
    const date = Temporal.Now.plainDateISO().toString()

    // Add new counts
    for (const { title, count } of data) {
      const newEntry = formatCitationLine(title, count, date)

      // Insert as low as possible but before the BBT citation key
      insertBeforeMatch(filteredExtras, CITATION_KEY_PATTERN, newEntry)
      debugLog('Citation debug - Added new entry:', newEntry)
    }

    // Join and set
    const newExtra = filteredExtras.join('\n')
    item.setField('extra', newExtra)
    await item.saveTx({ skipDateModifiedUpdate: true })
    debugLog('Citation debug - New Extra field:', newExtra)
  }

  /**
   * Extract citation count from the Extra field for display in custom column
   * @param item Zotero item
   * @returns Object with counts and databases for rendering
   */
  static getCitationCountForColumn(item: Zotero.Item): { counts: string[]; databases: string[] } | null {
    // Get user's preferred database order
    const databaseOrder = getPref('databaseOrder') || 'crossref'
    const operationsIncluded = databaseOrder.split(',').map((db: string) => db.trim())

    const extra = item.getField('extra')
    if (!extra) {
      return null
    }

    const extras = extra.split('\n')
    const found: Record<string, number> = {}

    for (const tag_ of operationsIncluded) {
      found[tag_] = -1 // Initialize with -1 to indicate not found
    }

    for (const tag_ of operationsIncluded) {
      const tagName = getOperationName(tag_)
      // Escaped: display names come from FTL. This runs in the column paint
      // path, where an unbalanced paren would throw once per rendered cell.
      const safeTag = escapeRegExp(tagName)
      const patt0 = new RegExp(`^Citations: *(\\d+) *\\(${safeTag}\\) *\\[\\d{4}-\\d{1,2}-\\d{1,2}\\]`, 'i') ///REGEXP
      const patt1 = new RegExp(`^Citations: *(\\d+) *\\(${safeTag}\\)`, 'i') ///REGEXP

      for (const ex of extras) {
        let match = patt0.exec(ex)
        if (!match) {
          match = patt1.exec(ex)
        }

        if (match?.[1]) {
          found[tag_] = parseInt(match[1])
          break
        }
      }
    }

    // Format output
    const counts: string[] = []
    const databases: string[] = []

    for (const tag of operationsIncluded) {
      const count = found[tag]
      counts.push(count >= 0 ? count.toString() : '-')
      databases.push(tag)
    }

    // Only return if at least one count was found
    const hasAnyCount = counts.some((count) => count !== '-')
    return hasAnyCount ? { counts, databases } : null
  }

  /**
   * Extract citation count from Extra field
   * @param item Zotero item
   * @param tag Citation source tag
   * @returns Citation count or -1 if not found
   */
}

class DBInterface {
  /**
   * Get citation count from Crossref with enhanced status information
   * @param item Zotero item
   * @returns LookupResult with count and status
   */
  static async getCrossrefCountEnhanced(item: Zotero.Item): Promise<LookupResult> {
    const identifier = Helpers.getItemIdentifier(item)
    if (identifier?.type !== 'doi') {
      debugLog('Citation debug - No DOI found for item:', item.id)
      return { count: -1, status: 'no_identifier', message: 'No DOI found' }
    }
    const edoi = encodeIdentifierPath(identifier.id)
    debugLog('Citation debug - Encoded DOI:', edoi)

    // Apply adaptive rate limiting
    await RateLimitManager.waitForRateLimit('crossref')

    const style = 'vnd.citationstyles.csl+json'

    /**
     * Fetch one endpoint and classify the outcome.
     *
     * Response status is checked *before* the body is parsed. Previously this
     * was `fetch(url).then((r) => r.json())` with no `r.ok` check, so a 5xx
     * carrying a JSON error body parsed cleanly, produced `undefined` for the
     * count field, and was reported as `not_found` -- which the ignore cache
     * then persisted for up to 180 days.
     */
    const attempt = async (
      url: string,
      init?: RequestInit,
    ): Promise<{ ok: true; body: unknown } | { ok: false; status: LookupStatus; message: string }> => {
      let response: Awaited<ReturnType<typeof lookupFetch>>
      try {
        response = await lookupFetch(url, init)
      } catch (err) {
        work.check()
        debugLog('Citation debug - Crossref request failed:', err)
        return { ok: false, status: classifyThrown(), message: 'Network request failed' }
      }

      debugLog('Citation debug - Crossref response status:', response.status)

      if (!response.ok) {
        const status = classifyHttpStatus(response.status)
        // 429 handling used to exist only on the DOI.org fallback, so the
        // primary endpoint never backed off.
        if (status === 'rate_limited') {
          RateLimitManager.handleRateLimit('crossref')
        }
        return { ok: false, status, message: `HTTP ${response.status}` }
      }

      return response
    }

    const primary = await attempt(`https://api.crossref.org/works/${edoi}/transform/application/${style}`, {
      headers: REQUEST_HEADERS,
    })

    let outcome = primary
    if (!outcome.ok && outcome.status !== 'not_found') {
      // A definite 404 is the provider's answer; anything else is worth a
      // second opinion from the DOI resolver.
      debugLog('Citation debug - Crossref API unavailable, trying DOI.org')
      await RateLimitManager.waitForRateLimit('crossref')
      outcome = await attempt(`https://doi.org/${edoi}`, {
        headers: { ...REQUEST_HEADERS, Accept: `application/${style}` },
      })
    }

    if (!outcome.ok) {
      return { count: outcome.status === 'not_found' ? 0 : -1, status: outcome.status, message: outcome.message }
    }

    const body = outcome.body
    if (typeof body !== 'object' || body === null) {
      return { count: -1, status: 'transient_error', message: 'Unexpected response shape' }
    }

    const raw = (body as Record<string, unknown>)['is-referenced-by-count']
    if (raw === undefined) {
      // The DOI resolved but carries no count. That is a genuine statement
      // about the item, unlike a transport failure.
      debugLog('Citation debug - No is-referenced-by-count field in response')
      return { count: 0, status: 'not_found', message: 'No citation count field in response' }
    }

    const count = parseCitationCount(raw)
    if (count === null) {
      debugLog('Citation debug - Unusable is-referenced-by-count:', raw)
      return { count: -1, status: 'api_error', message: 'Invalid citation count in response' }
    }

    debugLog('Citation debug - is-referenced-by-count:', count)
    RateLimitManager.handleSuccess('crossref')
    return { count, status: 'success' }
  }

  /**
   * Get citation count from INSPIRE with enhanced status information
   * @param item Zotero item
   * @returns LookupResult with count and status
   */
  static async getInspireCountEnhanced(item: Zotero.Item): Promise<LookupResult> {
    const identifiers = Helpers.getAllItemIdentifiers(item)
    if (identifiers.length === 0) {
      debugLog('Citation debug - No DOI or arXiv ID found for item:', item.id)
      return { count: -1, status: 'no_identifier', message: 'No DOI or arXiv ID found' }
    }

    // Track *why* the identifiers failed. Previously every failure -- 404,
    // network error, malformed body -- did the same `continue`, and the loop
    // then returned `not_found` unconditionally. So an INSPIRE outage was
    // recorded as "this item has no citations" and persisted for months.
    let sawTransient = false
    let sawApiError = false

    for (const identifier of identifiers) {
      debugLog(`Citation debug - Trying INSPIRE with ${identifier.type} ID: ${identifier.id} from ${identifier.source}`)

      // Apply adaptive rate limiting
      await RateLimitManager.waitForRateLimit('inspire')

      // INSPIRE's external-identifier endpoints are singular. This read `dois`
      // for years, so every DOI lookup 404'd and success was only ever
      // reachable through an arXiv identifier.
      const type = identifier.type === 'doi' ? 'doi' : 'arxiv'
      // INSPIRE 404s versioned arXiv ids, so the version is dropped here rather
      // than at extraction. Only on the arXiv branch: a DOI suffix is opaque and
      // may legitimately end in something shaped like `v2`.
      const lookupId = identifier.type === 'arxiv' ? stripArxivVersion(identifier.id) : identifier.id
      const url = `https://inspirehep.net/api/${type}/${encodeIdentifierPath(lookupId)}`
      debugLog('Citation debug - Fetching from INSPIRE API:', url)

      let response: Awaited<ReturnType<typeof lookupFetch>>
      try {
        response = await lookupFetch(url, { headers: REQUEST_HEADERS })
      } catch (err) {
        work.check()
        debugLog(`Citation debug - INSPIRE request failed for ${identifier.id}:`, err)
        sawTransient = true
        continue
      }

      if (!response.ok) {
        const status = classifyHttpStatus(response.status)
        if (status === 'rate_limited') {
          RateLimitManager.handleRateLimit('inspire')
          return { count: -1, status: 'rate_limited', message: 'API rate limit exceeded' }
        }
        if (status === 'transient_error') sawTransient = true
        else if (status === 'api_error') sawApiError = true
        debugLog(`Citation debug - INSPIRE HTTP ${response.status} for ${identifier.id} (${status})`)
        continue
      }

      const body = response.body
      const metadata = (body as { metadata?: Record<string, unknown> } | null)?.metadata
      const count = parseCitationCount(metadata?.citation_count)
      if (count === null) {
        debugLog(`Citation debug - No usable citation_count for ${identifier.id}, trying next identifier`)
        // The record resolved but carries no count: authoritative for this
        // identifier, so it does not set a failure flag.
        continue
      }

      debugLog(`INSPIRE citation count: ${count} (via ${identifier.type} ${identifier.id} from ${identifier.source})`)
      RateLimitManager.handleSuccess('inspire')
      return { count, status: 'success' }
    }

    // Precedence mirrors semanticScholarClient.core: a transient failure
    // anywhere outranks a 404 elsewhere, because the item might well be present
    // behind the identifier that could not be checked. Only when *every* usable
    // identifier gave an authoritative answer is `not_found` justified -- and
    // only that answer is allowed to persist.
    if (sawTransient) {
      return { count: -1, status: 'transient_error', message: 'INSPIRE lookup failed for every identifier' }
    }
    if (sawApiError) {
      return { count: -1, status: 'api_error', message: 'INSPIRE rejected every identifier' }
    }
    return { count: 0, status: 'not_found', message: 'No valid identifiers found in INSPIRE' }
  }

  /**
   * Get citation count from Semantic Scholar with enhanced status information
   * @param item Zotero item
   * @returns LookupResult with count and status
   */
  static async getSemanticScholarCountEnhanced(item: Zotero.Item): Promise<LookupResult> {
    // The scheduling filters should already keep this off the degraded path. If
    // one is missed, return a result that never persists an item ignore.
    if (!isSemanticScholarAvailable()) return semanticScholarUnavailableResult()
    // The dedicated client handles authentication, pacing, retries, and identifier fallback.
    const identifiers = Helpers.getAllItemIdentifiers(item)
    return getSemanticScholarClient().lookupCitationCount(identifiers)
  }
}

type Batch = { ids: number[]; source: 'selection' | 'add'; ui?: Feedback }
const batches: Batch[] = []
let processing = false

function cancelManualUpdate() {
  for (const batch of batches) batch.ui?.close()
  batches.length = 0
}

function enqueue(ids: readonly (number | string)[], owner?: Window | null) {
  if (!addon.data.alive) return
  const batch: Batch =
    owner === undefined
      ? { ids: itemIDs(ids), source: 'add' }
      : { ids: itemIDs(ids), source: 'selection', ui: new Feedback(owner) }
  batches.push(batch)
  if (processing) {
    batch.ui?.message(getString('progress-queued'), 'default', true)
    return
  }
  void drain()
}

async function drain() {
  processing = true
  try {
    while (addon.data.alive && batches.length) {
      const batch = batches.shift()
      if (!batch) break
      try {
        await processBatch(batch)
      } catch (error) {
        batch.ui?.close()
        if (addon.data.alive) Zotero.debug(String(error))
      }
    }
  } finally {
    processing = false
  }
}

async function processBatch(batch: Batch) {
  const ui = (batch.ui ??= new Feedback(Zotero.getMainWindow()))
  ui.dismiss()
  const { items, incomplete } = await loadItems(batch.ids)
  if (!addon.data.alive) return ui.close()
  if (items.length === 0) {
    if (incomplete) ui.incomplete(0)
    else if (batch.source === 'selection') ui.message(getString('progress-no-valid-items'), 'fail')
    else ui.close()
    return
  }
  const databases = Helpers.getDatabaseArray()
  if (!databases.length) return incomplete ? ui.incomplete(0) : ui.close()
  const ordered = Helpers.orderTitleItems(items, databases)
  ui.open(getString('progress-getting-citation-tallies'))
  let count = 0
  for (const [index, item] of ordered.entries()) {
    work.check()
    const args = { current: index + 1, total: ordered.length }
    ui.update(getString('progress-item-counter', { args }), Math.round((index / ordered.length) * 100))
    if (await updateItem(item, databases)) count++
  }
  if (!addon.data.alive) return ui.close()
  if (incomplete) ui.incomplete(count)
  else ui.message(getString('progress-items-updated', { args: { count } }), 'success')
}

const COLUMN_RETRY_MS = 30_000
type ColumnRead = { phase: 'initial' | 'retry'; retryAt?: number }
const pending = new Map<number, ColumnRead>()
const attempted = new WeakMap<Zotero.Item, ColumnRead>()
const deferred = new Map<number, ColumnRead>()
let retryTimer: ReturnType<typeof setTimeout> | undefined
let loading = false
let needsSort = false

/** Coalesce even when the tree requests the same row repeatedly while sorting. */
function requestColumnData(item: Zotero.Item) {
  const previous = attempted.get(item)
  if (previous && (previous.retryAt === undefined || performance.now() < previous.retryAt)) return
  const active = pending.get(item.id) ?? deferred.get(item.id)
  const read: ColumnRead = active ?? { phase: 'initial' }
  attempted.set(item, read)
  if (!active) queueColumnRead(item.id, read)
}

function queueColumnRead(id: number, read: ColumnRead) {
  pending.set(id, read)
  if (loading) return
  loading = true
  queueMicrotask(() => {
    void loadColumnData().catch((error) => Zotero.debug(String(error)))
  })
}

/** Zotero caches the placeholder. Retry failed groups once without waiting for another render. */
function retryColumnReads() {
  retryTimer = undefined
  if (addon.data.alive) {
    for (const [id, read] of deferred) queueColumnRead(id, read)
  }
  deferred.clear()
}

async function loadColumnData() {
  let changed = false
  try {
    while (pending.size && addon.data.alive) {
      const ids = [...pending.keys()]
      const { items, failedIDs } = await loadItems(ids, false)
      if (!addon.data.alive) break
      for (const id of failedIDs) {
        const read = pending.get(id)
        if (!read) continue
        if (read.phase === 'initial') {
          read.phase = 'retry'
          deferred.set(id, read)
        } else {
          // After a prolonged outage only a later render may restart the read.
          read.retryAt = performance.now() + COLUMN_RETRY_MS
        }
      }
      if (deferred.size && retryTimer === undefined) retryTimer = setTimeout(retryColumnReads, COLUMN_RETRY_MS)
      for (const id of ids) pending.delete(id)
      if (items.length) changed = true
    }
  } finally {
    loading = false
  }
  if (changed && addon.data.alive) {
    needsSort = true
    refreshItemsTree()
  }
}

async function sortLoadedViews() {
  const key = addon.data.registrations?.column
  if (!needsSort || !key) return
  needsSort = false
  for (const win of Zotero.getMainWindows()) {
    for (const view of win.ZoteroPane?.libraryViews ?? []) {
      if (!addon.data.alive || win.closed) break
      try {
        const tree = view.loaded && view.itemsView
        if (tree && tree.getSortFields().includes(key)) await tree.sort()
      } catch (error) {
        Zotero.debug(String(error))
      }
    }
  }
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
}

function decodeColumnData(text: string) {
  try {
    const value: unknown = JSON.parse(text)
    if (
      value &&
      typeof value === 'object' &&
      'counts' in value &&
      'databases' in value &&
      isStringList(value.counts) &&
      isStringList(value.databases) &&
      value.counts.length === value.databases.length
    ) {
      return { counts: value.counts, databases: value.databases }
    }
  } catch {
    // An old or malformed cached value is an empty cell.
  }
  return null
}

const notifierCallback = {
  notify(event: string, type: string, ids: number[] | string[]) {
    if (event === 'refresh' && type === 'itemtree' && addon.data.alive) return sortLoadedViews()
    if (event === 'add' && type === 'item' && addon.data.alive && getPref('fetchOnAdd') === 'true') enqueue(ids)
  },
}

/** Acquire once, outside both the title and identifier paths. */
function updateItem(
  item: Zotero.Item,
  operations?: string[] | string,
  automatic = false,
  stillDue?: (item: Zotero.Item) => boolean,
): Promise<boolean> {
  return work.forItem(item.id, async () => {
    try {
      if (!canUpdate(item) || (stillDue && !stillDue(item))) return false
      return await updateLocked(item, operations, automatic)
    } catch (e) {
      if (isErrorNamed(e, 'AbortError')) throw e
      Zotero.debug('Citation Tally: error updating item ' + item.id + ': ' + describeUpdateError(e))
    }
    return false
  })
}

function canUpdate(item: Zotero.Item) {
  return addon.data.alive && Zotero.Items.exists(item.id) && eligible(item)
}

async function updateLocked(
  item: Zotero.Item,
  operations?: string[] | string,
  isAutoUpdate: boolean = false,
): Promise<boolean> {
  debugLog('Citation debug - Updating item:', item.id, 'title:', item.getField('title'))

  const databases = Helpers.getDatabaseArray(operations)
  if (databases.length === 0) {
    debugLog('Citation debug - No databases configured, skipping item:', item.id)
    return false
  }

  const identity = JSON.stringify(Helpers.getAllItemIdentifiers(item))
  const current = () => canUpdate(item) && JSON.stringify(Helpers.getAllItemIdentifiers(item)) === identity
  const data: CountArray = []
  let titleUpdated = false
  for (const operation of databases) {
    if (!current()) return false
    const titleOnly =
      operation === 'semanticscholar' &&
      Helpers.titleLookupEnabled() &&
      Helpers.getAllItemIdentifiers(item).length === 0
    if (isAutoUpdate && !titleOnly && IgnoredItemsManager.isIgnored(item.id, operation, true)) {
      debugLog(`Citation debug - Skipping ${operation} for item ${item.id} (marked as ignored)`)
      continue
    }

    let result: LookupResult
    if (operation === 'crossref') {
      result = await DBInterface.getCrossrefCountEnhanced(item)
    } else if (operation === 'inspire') {
      result = await DBInterface.getInspireCountEnhanced(item)
    } else if (operation === 'semanticscholar') {
      if (titleOnly) {
        result = await lookupItemTitle(item, isAutoUpdate)
      } else {
        result = await DBInterface.getSemanticScholarCountEnhanced(item)
        if (!current()) return false
        if (result.status === 'success') {
          const history = parseTitleHistory(getPref('semanticScholarTitleHistory'))
          delete history[String(item.id)]
          setPref('semanticScholarTitleHistory', serializeTitleHistory(history))
        }
      }
    } else {
      continue
    }

    // Once the plugin is shut down, don't write to the ignore cache or the item.
    if (!current()) return false

    if (result.status === 'success' && result.count >= 0) {
      IgnoredItemsManager.clearIgnoredItem(item.id, operation)
      if (titleOnly) titleUpdated = true
      else data.push({ title: getOperationName(operation), count: result.count })
    } else {
      // Only an authoritative not-found is persistent; a missing identifier is
      // cached for the session. Provider failures record nothing -- see
      // `getIgnorePolicy`.
      const policy = titleOnly ? 'none' : getIgnorePolicy(result.status, isAutoUpdate)
      if (policy === 'session') {
        IgnoredItemsManager.markAsIgnored(item.id, operation, 'no_identifier', false)
      } else if (policy === 'persistent') {
        IgnoredItemsManager.markAsIgnored(item.id, operation, 'not_found', true)
      }
      debugLog(`Citation debug - ${operation} for item ${item.id}: ${result.status} (${result.message ?? ''})`)
    }
  }

  if (!current()) return false
  if (data.length > 0) {
    await Core.setCitationCount(item, data)
    return true
  }
  return titleUpdated
}

/** Look up the captured title, with retry history isolated from identifier lookups. */
async function lookupItemTitle(item: Zotero.Item, automatic: boolean): Promise<LookupResult> {
  const title = item.getField('title') || ''
  const id = String(item.id)
  let history = parseTitleHistory(getPref('semanticScholarTitleHistory'))
  const previous = history[id]
  if (previous && previous.title !== title) {
    const extra = item.getField('extra') || ''
    const { kept } = stripCitationLines(extra.split('\n'), [getOperationName('semanticscholar')])
    if (kept.join('\n') !== extra) {
      item.setField('extra', kept.join('\n'))
      await item.saveTx({ skipDateModifiedUpdate: true })
    }
    if (!canUpdate(item) || item.getField('title') !== title || Helpers.getAllItemIdentifiers(item).length)
      return { count: -1, status: 'transient_error' }
    history = parseTitleHistory(getPref('semanticScholarTitleHistory'))
    history[id] = { title, matched: false }
    setPref('semanticScholarTitleHistory', serializeTitleHistory(history))
  }
  if (!title.trim()) return { count: -1, status: 'no_identifier' }
  if (automatic && !titleRetryDue(history[id], title, Temporal.Now.instant()))
    return { count: -1, status: 'no_title_match' }
  if (!history[id] || history[id].title !== title) {
    history[id] = { title, matched: false }
    setPref('semanticScholarTitleHistory', serializeTitleHistory(history))
  }
  const result = await getSemanticScholarClient().lookupTitleCount(title)
  if (!canUpdate(item) || (item.getField('title') || '') !== title || Helpers.getAllItemIdentifiers(item).length > 0) {
    return { count: -1, status: 'transient_error', message: 'Item changed during title lookup' }
  }
  if (result.status === 'success') {
    await Core.setCitationCount(item, [{ title: getOperationName('semanticscholar'), count: result.count }])
  }
  if (!canUpdate(item) || item.getField('title') !== title || Helpers.getAllItemIdentifiers(item).length)
    return { count: -1, status: 'transient_error' }
  history = parseTitleHistory(getPref('semanticScholarTitleHistory'))
  if (result.status === 'success') history[id] = { title, matched: true }
  if (result.status === 'no_title_match') {
    const count = history[id]?.title === title ? (history[id].noMatch?.count ?? 0) + 1 : 1
    history[id] = { title, matched: false, noMatch: { count, lastChecked: Temporal.Now.instant().toString() } }
  }
  setPref('semanticScholarTitleHistory', serializeTitleHistory(history))
  return result
}

class BasicRegistrar {
  static registerPrefs() {
    return Zotero.PreferencePanes.register({
      scripts: [rootURI + 'content/preferences.js'],
      pluginID: addon.data.config.addonID,
      src: rootURI + 'content/preferences.xhtml',
      label: getString('prefs-title'),
      image: `chrome://${addon.data.config.addonRef}/content/icons/favicon.png`,
    })
  }
}

class UIRegistrar {
  /**
   * Register custom column to display citation counts
   */
  static registerCitationColumn() {
    debugLog('Citation debug - Registering citation count column')
    return Zotero.ItemTreeManager.registerColumn({
      pluginID: addon.data.config.addonID,
      dataKey: 'citationCount',
      label: getString('column-citations'),
      width: '80',
      // staticWidth: true,
      flex: 0,
      zoteroPersist: ['width', 'ordinal', 'hidden', 'sortDirection'],
      dataProvider(item) {
        try {
          if (!(item instanceof Zotero.Item) || !item.isRegularItem()) return '-'
          const result = Core.getCitationCountForColumn(item)
          attempted.delete(item)
          return result ? JSON.stringify(result) : '-'
        } catch (error) {
          if (addon.data.alive && isErrorNamed(error, 'UnloadedDataException')) requestColumnData(item)
          return '-'
        }
      },
      renderCell(index, data, column, isFirstColumn, doc) {
        const span = doc.createElement('span')
        span.className = `cell ${column.className}`
        span.style.textAlign = 'center'

        if (!data || data === '-') {
          // Inherit the neutral cell text color, including in colored-count mode.
          span.innerText = '-'
          return span
        }

        const dataToUse = decodeColumnData(data)
        if (!dataToUse) {
          span.innerText = '-'
          return span
        }
        const colors = doc.defaultView?.matchMedia('(prefers-color-scheme: dark)')?.matches
          ? databaseColorsDark
          : databaseColorsLight
        const useColors = getPref('useColors') === 'color' && dataToUse.databases.length > 1

        dataToUse.counts.forEach((count: string, idx: number) => {
          if (idx > 0) {
            const separator = doc.createElement('span')
            separator.innerText = ' | '
            separator.style.opacity = '0.25'
            span.appendChild(separator)
          }

          const countSpan = doc.createElement('span')
          countSpan.innerText = count
          if (useColors) {
            countSpan.style.color = colors[dataToUse.databases[idx]] || '#000'
            countSpan.style.fontWeight = '500'
          }
          span.appendChild(countSpan)
        })

        // Add tooltip with database names
        const tooltip = dataToUse.databases
          .map((db: string, idx: number) => {
            const displayName = getOperationName(db)
            return getString('tooltip-citation-tallies', { args: { displayName, count: dataToUse.counts[idx] } })
          })
          .join(', ')
        span.title = tooltip

        return span
      },
    })
  }

  /**
   * Register the notifier to detect new items
   */
  static registerNotifier() {
    // Registered once for the process, not once per window.
    if (notifierID !== null) return
    notifierID = Zotero.Notifier.registerObserver(notifierCallback, ['item', 'itemtree'], 'citation-tally', 100)
  }

  /**
   * Unregister the item notifier.
   *
   * This used to be driven by a `Zotero.Plugins` observer that watched for this
   * plugin's own shutdown -- an observer that was itself never removed. The
   * shutdown hook already runs on that path, so the indirection only added a
   * leak.
   */
  static unregisterNotifier() {
    pending.clear()
    deferred.clear()
    clearTimeout(retryTimer)
    retryTimer = undefined
    needsSort = false
    if (notifierID === null) return
    Zotero.Notifier.unregisterObserver(notifierID)
    notifierID = null
  }

  /**
   * Register observers for theme changes to update column colors
   */
  static registerThemeObservers() {
    registerThemeObservers()
  }

  /**
   * Unregister theme observers (call on shutdown)
   */
  static unregisterThemeObservers() {
    unregisterThemeObservers()
  }

  /** Per-window system-theme listener, registered on window load. */
  static registerWindowThemeListener(win: Window) {
    registerWindowThemeListener(win)
  }

  /** Per-window system-theme listener, removed on window unload. */
  static unregisterWindowThemeListener(win: Window) {
    unregisterWindowThemeListener(win)
  }

  /**
   * Register a context menu item to update citation counts for selected items
   */
  static registerCitationCountMenuItem() {
    return Zotero.MenuManager.registerMenu({
      menuID: `${addon.data.config.addonID}-update-citations`,
      pluginID: addon.data.config.addonID,
      target: 'main/library/item',
      menus: [
        {
          menuType: 'menuitem',
          l10nID: getLocaleID('menuitem-update-citation-tallies'),
          icon: `chrome://${addon.data.config.addonRef}/content/icons/tally.svg`,
          onShowing: (_, context) => {
            context.setVisible(Boolean(context.items?.some(eligible)))
          },
          onCommand: (_, context) => {
            const owner = context.menuElem?.ownerDocument?.defaultView ?? null
            const ids = context.items?.map((item) => item.id) ?? []
            notifySemanticScholarUnavailable(owner)
            enqueue(ids, owner)
          },
        },
      ],
    })
  }

  /**
   * Register a menubar item to retally outdated item citations
   */
  static registerRetallyCitationsMenuItem(run: (owner: Window | null) => void) {
    return Zotero.MenuManager.registerMenu({
      menuID: `${addon.data.config.addonID}-retally-citations`,
      pluginID: addon.data.config.addonID,
      target: 'main/menubar/tools',
      menus: [
        {
          menuType: 'menuitem',
          l10nID: getLocaleID('menuitem-retally-outdated-citations'),
          onCommand: (_, context) => run(context.menuElem?.ownerDocument?.defaultView ?? null),
        },
      ],
    })
  }
}

// Export functions needed by autoupdate module
export {
  DBInterface,
  Core,
  Helpers,
  UIRegistrar,
  BasicRegistrar,
  updateItem,
  scheduleMonthlyCleanup,
  cancelMonthlyCleanup,
  cancelManualUpdate,
}
