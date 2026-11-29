import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseProcessStat, processTree } from './benchmark-resources.mjs'

test('parses Linux stat with spaces and parentheses in comm', () => {
  const fields = Array(22).fill('0')
  fields[0] = 'S'; fields[1] = '42'; fields[11] = '11'; fields[12] = '7'; fields[19] = '900'; fields[21] = '123'
  assert.deepEqual(parseProcessStat('123 (worker ) name) ' + fields.join(' ')), { pid: 123, parent: 42, ticks: 18, start: '900', rssPages: 123 })
  assert.throws(() => parseProcessStat('bad'))
})

test('process tree excludes unrelated processes and traverses grandchildren', () => {
  const records = [{ pid: 1, parent: 0 }, { pid: 2, parent: 1 }, { pid: 3, parent: 2 }, { pid: 4, parent: 3 }, { pid: 5, parent: 1 }]
  assert.deepEqual(processTree(records, 2).map(record => record.pid), [2, 3, 4])
  assert.deepEqual(processTree(records, 99), [])
})
