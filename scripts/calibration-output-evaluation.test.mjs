import { test } from 'node:test'
import assert from 'node:assert/strict'
import { independentWindows } from './calibration-output-evaluation.mjs'

test('independent windows remain outside every production interval', () => {
  for (const duration of [5, 18, 90, 100, 300, 600, 7200]) {
    const positions = [0.1, 0.5, 0.9], sampleDuration = 30
    const length = Math.min(sampleDuration, duration / positions.length)
    const occupied = positions.map(position => {
      const start = Math.max(0, Math.min(duration - length, duration * position - length / 2))
      return [start, start + length]
    })
    const windows = independentWindows(duration, positions, sampleDuration)
    assert.ok(windows.length <= 2)
    for (const window of windows) {
      assert.ok(window.startSeconds >= 0 && window.startSeconds + window.durationSeconds <= duration)
      assert.ok(occupied.every(([start, stop]) => window.startSeconds >= stop || window.startSeconds + window.durationSeconds <= start))
    }
    if (duration === 18) assert.equal(windows.length, 0)
    if (duration === 600) assert.equal(windows.length, 2)
  }
})
