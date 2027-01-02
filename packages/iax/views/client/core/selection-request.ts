/**
 * A selection waiting for the pane that will apply it.
 *
 * WHY A TABLE OF OUR OWN AND NOT THE TAB'S PARAMS. The harness carries `params`
 * with a resource address and a document body can read them -- but the `file`
 * resource type's params belong to the document-preview package, and
 * declaration merging does not let a second package add a field to the same
 * key. So the selection travels beside the address rather than inside it.
 *
 * WHY AN OBSERVABLE AND NOT A ONE-SHOT. The pane for this address may already be
 * mounted -- asking to show another part of the same document is the same tab --
 * and a mounted body gets no new props for a navigation that does not change
 * its address. So the pane subscribes here and applies whatever arrives for the
 * address it is showing.
 *
 * IN MEMORY, SO A RELOAD SHOWS EVERYTHING. Nothing here survives a page reload.
 * The degradation is the good one: the document is still open, and it draws in
 * full rather than drawing nothing.
 */
interface PendingSelection {
  /** The view's own line format: element ids, one per line. Empty = everything. */
  readonly selection: string
  readonly at: number
}

const pending = new Map<string, PendingSelection>()
const listeners = new Set<(address: string) => void>()

/** Tell the pane showing `address` what to draw. */
export function requestSelection(address: string, selection: string): void {
  pending.set(address, { selection, at: Date.now() })
  for (const listener of listeners) listener(address)
}

/** What the pane showing `address` was last asked to draw, if anything. */
export function selectionFor(address: string): PendingSelection | undefined {
  return pending.get(address)
}

/** Watch for selections aimed at any address. Returns its own unsubscribe. */
export function observeSelections(listener: (address: string) => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
