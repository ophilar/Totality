import { describe, expect, it, vi } from 'vitest'
import type { Database } from 'sql.js'
import { querySqlJs, SqlJsReadSnapshot } from '@main/providers/utils/SqlJsDatabase'

describe('shared SQL.js statement lifetime', () => {
  it('binds parameters, reads rows and frees the statement', () => {
    const statement = {
      bind: vi.fn(),
      step: vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false),
      getAsObject: vi.fn().mockReturnValue({ count: 3 }),
      free: vi.fn(),
    }
    const database = { prepare: vi.fn().mockReturnValue(statement) } as unknown as Database
    expect(querySqlJs(database, 'SELECT ?', [3])).toEqual([{ count: 3 }])
    expect(statement.bind).toHaveBeenCalledExactlyOnceWith([3])
    expect(statement.free).toHaveBeenCalledOnce()
  })

  it.each(['bind', 'step', 'getAsObject'] as const)('frees the statement if %s throws', method => {
    const statement = {
      bind: vi.fn(),
      step: vi.fn().mockReturnValue(true),
      getAsObject: vi.fn(),
      free: vi.fn(),
    }
    statement[method].mockImplementation(() => { throw new Error('query failed') })
    const database = { prepare: vi.fn().mockReturnValue(statement) } as unknown as Database
    expect(() => querySqlJs(database, 'SELECT ?', [3])).toThrow('query failed')
    expect(statement.free).toHaveBeenCalledOnce()
  })
})


describe('overlapping read snapshot ownership', () => {
  it('closes only after the last reader releases and reopens a fresh snapshot', () => {
    const snapshot = new SqlJsReadSnapshot()
    const first = { close: vi.fn() } as unknown as Database
    const second = { close: vi.fn() } as unknown as Database
    const open = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second)
    expect(snapshot.retain()).toBe(false)
    snapshot.acquire(open)
    expect(snapshot.retain()).toBe(true)
    expect(open).toHaveBeenCalledTimes(1)
    snapshot.release()
    expect(first.close).not.toHaveBeenCalled()
    expect(snapshot.current).toBe(first)
    snapshot.release()
    expect(first.close).toHaveBeenCalledOnce()
    expect(snapshot.current).toBeNull()
    snapshot.acquire(open)
    expect(snapshot.current).toBe(second)
    snapshot.release()
    expect(second.close).toHaveBeenCalledOnce()
  })

  it('does not consume a lease when opening fails', () => {
    const snapshot = new SqlJsReadSnapshot()
    expect(() => snapshot.acquire(() => { throw new Error('unreadable') })).toThrow('unreadable')
    expect(snapshot.current).toBeNull()
    expect(() => snapshot.release()).toThrow('without an active reader')
  })
})
