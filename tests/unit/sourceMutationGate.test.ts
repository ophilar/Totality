import { describe, expect, it } from 'vitest'
import { blocksSourceTask, sourceMutations } from '@main/services/utils/sourceMutationGate'

describe('source mutation queue admission', () => {
  it('blocks the changed source and global jobs, not unrelated sources', () => {
    sourceMutations.add('source-a')
    try {
      expect(blocksSourceTask('source-a')).toBe(true)
      expect(blocksSourceTask()).toBe(true)
      expect(blocksSourceTask('source-b')).toBe(false)
    } finally {
      sourceMutations.delete('source-a')
    }
    expect(blocksSourceTask()).toBe(false)
  })
})
