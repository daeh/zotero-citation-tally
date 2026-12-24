import { WorkScope } from '../utils/work'

export const work = new WorkScope()

export function eligible(item: Zotero.Item): boolean {
  return item.isRegularItem() && !item.isFeedItem && !item.deleted && item.isEditable()
}

export function itemIDs(ids: readonly (number | string)[]) {
  return [...new Set(ids.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))]
}

export function* chunks(ids: readonly number[]) {
  for (let offset = 0; offset < ids.length; offset += 100) yield ids.slice(offset, offset + 100)
}

async function loadGroup(group: number[], forUpdate: boolean) {
  const items = await Zotero.Items.getAsync(group)
  if (!addon.data.alive) return []
  const candidates = forUpdate ? items.filter(eligible) : items
  if (!candidates.length) return []
  await Zotero.Items.loadDataTypes(candidates, ['itemData'])
  // getAsync returns cached objects first. Restore the captured order.
  const byID = new Map(candidates.map((item) => [item.id, item]))
  return group.flatMap((id) => byID.get(id) ?? [])
}

/** Retry a failed read once. Never count an unread group as ineligible. */
export async function loadItems(ids: readonly number[], forUpdate = true) {
  const items: Zotero.Item[] = []
  const failedIDs: number[] = []
  for (const group of chunks(ids)) {
    if (!addon.data.alive) break
    for (let attempt = 0; attempt < 2 && addon.data.alive; attempt++) {
      try {
        const loaded = await loadGroup(group, forUpdate)
        if (addon.data.alive) items.push(...loaded)
        break
      } catch (error) {
        if (attempt === 1) failedIDs.push(...group)
        Zotero.debug('Citation Tally: failed to load item data: ' + String(error))
      }
    }
  }
  return { items, incomplete: failedIDs.length > 0, failedIDs }
}
