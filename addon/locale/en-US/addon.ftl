menuitem-update-citation-tallies =
    .label = Update Citation Tallies
menuitem-retally-outdated-citations =
    .label = Retally outdated item citations
prefs-title = Citation Tally
prefs-table-title = Title
prefs-table-detail = Detail

# Progress window messages
progress-queued = Citation update queued
progress-retally-offline = Zotero is offline. Check your connection and try Retally again.
progress-retally-running = Retally already running
progress-offline = Maximum retries reached. Please check your connection.
progress-getting-citation-tallies = Getting citation tallies
progress-no-valid-items = No valid items selected for citation tally update.
progress-items-updated = Citation tallies updated for { $count } items.
progress-incomplete = Some items could not be loaded. { $count ->
    [one] One item was updated.
   *[other] { $count } items were updated.
}
progress-item-counter = Item { $current } of { $total }

# Auto-update messages
auto-update-title = { $addonName } - Autoupdating (Click to Hide)
auto-update-updating-outdated = Updating { $count } outdated citations...
auto-update-updating-item = Updating item { $current } of { $total }
auto-update-connection-retry = Connection issue, retrying... ({ $current }/{ $max })
auto-update-stopped = Auto update stopped: { $error }
auto-update-completed = Auto update completed: { $updated }/{ $total } items updated

# Database display names
database-crossref = Crossref
database-inspire = INSPIRE
database-semanticscholar = SemanticScholar

# Semantic Scholar API key
semantic-scholar-key-rejected = Semantic Scholar rejected your API key. Citation Tally has stopped using it and will try again later.
semantic-scholar-unavailable = Semantic Scholar isn't available and has been turned off. The other citation databases still work.

# Column and tooltip
column-citations = Citations
tooltip-citation-tallies = { $displayName }: { $count }