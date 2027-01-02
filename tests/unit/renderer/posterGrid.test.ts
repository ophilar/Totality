import { describe, expect, it } from 'vitest'
import { posterGridStyle } from '../../../src/renderer/src/components/library/posterGrid'

describe('poster grid layout', () => {
  it('preserves the phone grid and desktop user scale', () => {
    expect(posterGridStyle(3, true, false)).toBeUndefined()
    expect(posterGridStyle(3, false, false)).toEqual({ gridTemplateColumns: 'repeat(auto-fill, 160px)' })
  })

  it('uses the selected scale and allows tablet columns to shrink to their actual container', () => {
    expect(posterGridStyle(1, false, true)).toEqual({ gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 120px), 1fr))' })
    expect(posterGridStyle(7, false, true)).toEqual({ gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 300px), 1fr))' })
  })
})
