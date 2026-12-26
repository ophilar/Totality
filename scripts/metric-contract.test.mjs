import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isOptimizationMetricBasis, sameOptimizationMetricContract, SDR_VMAF_V1_MODEL, HDR_VMAF_V1_MODEL } from '../src/main/services/OptimizationMetricContract.mjs'

const basis = { model: SDR_VMAF_V1_MODEL, domain: 'sdr', vmafMaximum: 100, qualityContract: 'uncalibrated', colorEvidence: 'embedded', rangeEvidence: 'embedded' }

test('compares valid scoring contracts independently of provenance route', () => {
  assert.equal(sameOptimizationMetricContract(basis, basis), true)
  assert.equal(sameOptimizationMetricContract(basis, { ...basis, colorEvidence: 'inferred', rangeEvidence: 'measured' }), true)
  assert.equal(sameOptimizationMetricContract(basis, { ...basis, qualityContract: 'calibrated' }), false)
})

test('rejects missing, malformed and unsupported metric evidence even when both operands agree', () => {
  for (const invalid of [undefined, null, {}, { ...basis, colorEvidence: undefined }, { ...basis, rangeEvidence: 'invalid' }, { ...basis, vmafMaximum: 101 }, { ...basis, model: HDR_VMAF_V1_MODEL, domain: 'hdr10' }]) {
    assert.equal(isOptimizationMetricBasis(invalid), false)
    assert.equal(sameOptimizationMetricContract(invalid, invalid), false)
    assert.equal(sameOptimizationMetricContract(basis, invalid), false)
  }
})
