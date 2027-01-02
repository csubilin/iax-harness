/** The primary window's last normal geometry, stored beside the other device preferences in Electron userData. */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** File under Electron userData holding the primary window's geometry. */
export const WINDOW_STATE_FILE = 'window-state.json'
/** First-launch size before any window has been closed. */
export const WINDOW_DEFAULT_WIDTH = 1280
export const WINDOW_DEFAULT_HEIGHT = 820
/** Contract minimum, shared with the BrowserWindow options. */
export const WINDOW_MIN_WIDTH = 520
export const WINDOW_MIN_HEIGHT = 600

/** A rectangle in Electron's screen coordinates (DIP). */
export interface WindowBounds {
  x: number
  y: number
  width: number
  height: number
}

/** The primary window's normal bounds and maximized state. */
export interface WindowState {
  bounds: WindowBounds
  maximized: boolean
}

/** A sane maximum that rejects a corrupted record without limiting real displays. */
const WINDOW_MAX_SIZE = 16384

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * Read the saved primary-window geometry.
 * @param userData - Electron-owned userData directory.
 * @returns the validated state, or undefined when absent or invalid.
 */
export function readWindowState(userData: string): WindowState | undefined {
  let raw: string
  try { raw = readFileSync(join(userData, WINDOW_STATE_FILE), 'utf8') } catch (_unreadable) { return undefined }
  let saved: unknown
  try { saved = JSON.parse(raw) } catch (_invalidJson) { return undefined }
  if (typeof saved !== 'object' || saved === null) return undefined
  const { bounds, maximized } = saved as { bounds?: unknown; maximized?: unknown }
  if (typeof bounds !== 'object' || bounds === null) return undefined
  const { x, y, width, height } = bounds as Record<string, unknown>
  if (!finite(x) || !finite(y) || !finite(width) || !finite(height)) return undefined
  if (width < WINDOW_MIN_WIDTH || height < WINDOW_MIN_HEIGHT || width > WINDOW_MAX_SIZE || height > WINDOW_MAX_SIZE) return undefined
  return { bounds: { x, y, width, height }, maximized: maximized === true }
}

/**
 * Save the primary window's geometry; a failed write leaves the window usable and only forgets the position.
 * @param userData - Electron-owned userData directory.
 * @param state - normal bounds and maximized state at close time.
 */
export function writeWindowState(userData: string, state: WindowState): void {
  try { writeFileSync(join(userData, WINDOW_STATE_FILE), JSON.stringify(state), { mode: 0o600 }) }
  catch (error) { console.error('Desktop window state could not be saved:', error) }
}

/**
 * Whether any connected display still shows part of the window.
 * @param bounds - saved window rectangle.
 * @param workAreas - each display's work area.
 * @returns true when the rectangle intersects at least one work area.
 */
export function overlapsAnyDisplay(bounds: WindowBounds, workAreas: readonly WindowBounds[]): boolean {
  return workAreas.some(area => bounds.x < area.x + area.width && area.x < bounds.x + bounds.width
    && bounds.y < area.y + area.height && area.y < bounds.y + bounds.height)
}
