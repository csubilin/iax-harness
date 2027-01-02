import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  overlapsAnyDisplay, readWindowState, WINDOW_STATE_FILE, writeWindowState,
} from '../src/window-state.ts'

let directory: string

beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'dsh-window-state-')) })
afterEach(() => { rmSync(directory, { recursive: true, force: true }) })

describe('window state', () => {
  it('round-trips bounds and the maximized state', () => {
    const state = { bounds: { x: -1200, y: 40, width: 1100, height: 720 }, maximized: true }
    writeWindowState(directory, state)
    expect(readWindowState(directory)).toEqual(state)
  })

  it.each([
    ['malformed JSON', '{not json'],
    ['a missing bounds record', JSON.stringify({ maximized: false })],
    ['non-numeric bounds', JSON.stringify({ bounds: { x: 0, y: 0, width: 'wide', height: 700 }, maximized: false })],
    ['a size below the window minimum', JSON.stringify({ bounds: { x: 0, y: 0, width: 100, height: 700 }, maximized: false })],
  ])('ignores %s', (_label, raw) => {
    writeFileSync(join(directory, WINDOW_STATE_FILE), raw)
    expect(readWindowState(directory)).toBeUndefined()
  })

  it('reads an absent file as no saved state', () => {
    expect(readWindowState(directory)).toBeUndefined()
  })

  it('finds a window on any connected display', () => {
    const displays = [{ x: 0, y: 0, width: 1920, height: 1080 }]
    expect(overlapsAnyDisplay({ x: 100, y: 100, width: 800, height: 600 }, displays)).toBe(true)
    expect(overlapsAnyDisplay({ x: 1900, y: 100, width: 800, height: 600 }, displays)).toBe(true)
    expect(overlapsAnyDisplay({ x: 1920, y: 0, width: 800, height: 600 }, displays)).toBe(false)
  })
})
