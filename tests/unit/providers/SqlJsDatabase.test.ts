import { describe, expect, it, vi } from 'vitest'
import type { Database } from 'sql.js'
import { querySqlJs } from '@main/providers/utils/SqlJsDatabase'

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
