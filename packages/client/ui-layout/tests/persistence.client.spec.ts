// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from 'vitest'
import { FRAME_LAYOUT_KEY, readFrameLayout, writeFrameLayout } from '../src/client/persistence.ts'

beforeEach(() => { localStorage.clear() })

describe('frame layout persistence', () => {
  it('round-trips the column preference', () => {
    writeFrameLayout({ sidebar: 0, sidebarWidth: 360, rightbar: 520 })
    expect(readFrameLayout()).toEqual({ sidebar: 0, sidebarWidth: 360, rightbar: 520 })
  })

  it.each([
    ['missing', null],
    ['malformed', '{not json'],
    ['partial', JSON.stringify({ sidebar: 0 })],
    ['out of range', JSON.stringify({ sidebar: 1, sidebarWidth: 360, rightbar: null })],
    ['wrong types', JSON.stringify({ sidebar: 0, sidebarWidth: '360', rightbar: null })],
  ])('ignores a %s record', (_label, raw) => {
    if (raw !== null) localStorage.setItem(FRAME_LAYOUT_KEY, raw)
    expect(readFrameLayout()).toBeUndefined()
  })
})
