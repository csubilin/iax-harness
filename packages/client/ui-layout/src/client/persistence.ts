/** Validated frame column preferences persisted in browser storage; panel expansion belongs to its occupant. */
import { RIGHTBAR_MIN, SIDEBAR_MAX, SIDEBAR_MIN } from './columns.ts'

/** Storage key shared by the startup read and the live write. */
export const FRAME_LAYOUT_KEY = 'dsh.layout.v1'

/** The column preferences the frame remembers across reloads. */
export interface FrameLayoutPreference {
  /** Sidebar width in px; 0 while collapsed. */
  sidebar: number
  /** Last expanded sidebar width, restored by the next expansion. */
  sidebarWidth: number
  /** Right panel width in px, or null before its first opening. */
  rightbar: number | null
}

/** A finite width within its inclusive range, rounded like a dragged one. */
function widthWithin(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) return undefined
  return Math.round(value)
}

/**
 * Read the saved frame preference.
 * @returns the validated preference, or undefined when absent, unreadable or invalid.
 */
export function readFrameLayout(): FrameLayoutPreference | undefined {
  if (typeof localStorage === 'undefined') return undefined
  let raw: string | null
  try { raw = localStorage.getItem(FRAME_LAYOUT_KEY) }
  catch (_storageUnavailable) { return undefined }
  if (raw === null) return undefined
  try {
    const saved = JSON.parse(raw) as Record<string, unknown>
    const sidebarWidth = widthWithin(saved.sidebarWidth, SIDEBAR_MIN, SIDEBAR_MAX)
    const sidebar = saved.sidebar === 0 ? 0 : widthWithin(saved.sidebar, SIDEBAR_MIN, SIDEBAR_MAX)
    const rightbar = saved.rightbar === null ? null : widthWithin(saved.rightbar, RIGHTBAR_MIN, Number.MAX_SAFE_INTEGER)
    if (sidebarWidth === undefined || sidebar === undefined || rightbar === undefined) return undefined
    return { sidebar, sidebarWidth, rightbar }
  } catch (_invalidLayout) { return undefined }
}

/**
 * Persist the frame preference; a storage failure leaves the current layout usable.
 * @param preference - the columns' current widths.
 */
export function writeFrameLayout(preference: FrameLayoutPreference): void {
  if (typeof localStorage === 'undefined') return
  try { localStorage.setItem(FRAME_LAYOUT_KEY, JSON.stringify(preference)) }
  catch (error) { console.error('Frame layout persistence failed:', error) }
}
