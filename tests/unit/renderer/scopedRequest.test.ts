import { describe, expect, it } from 'vitest'
import { beginScopedRequest } from '../../../src/renderer/src/components/library/hooks/scopedRequest'

describe('source-scoped requests', () => {
  it('rejects previous responses after a source switch and switch back', () => {
    const first = new Map<string, number>()
    const current = { current: first }
    const old = beginScopedRequest(current, first, 'stats')
    current.current = new Map()
    const next = beginScopedRequest(current, current.current, 'stats')
    expect(old()).toBe(false)
    expect(next()).toBe(true)
    current.current = new Map()
    const returned = beginScopedRequest(current, current.current, 'stats')
    expect(old()).toBe(false)
    expect(next()).toBe(false)
    expect(returned()).toBe(true)
    expect(beginScopedRequest(current, first, 'stats')()).toBe(false)
    expect(returned()).toBe(true)
  })

  it('supersedes only requests for the same loader in the current scope', () => {
    const scope = new Map<string, number>()
    const current = { current: scope }
    const older = beginScopedRequest(current, scope, 'stats')
    const music = beginScopedRequest(current, scope, 'music')
    const newer = beginScopedRequest(current, scope, 'stats')
    expect(older()).toBe(false)
    expect(music()).toBe(true)
    expect(newer()).toBe(true)
  })
})
