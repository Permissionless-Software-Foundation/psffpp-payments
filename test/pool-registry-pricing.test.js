import assert from 'node:assert/strict'
import {
  computeSatsPerMb,
  requiredSats
} from '../lib/pool-registry/pricing.js'

describe('pool-registry pricing', function () {
  describe('computeSatsPerMb', function () {
    it('rounds up a fractional result', function () {
      // 0.01 USD/MB at 950 USD/BCH = 1052.631... sats/MB -> 1053
      assert.equal(computeSatsPerMb({ usdPerMb: 0.01, bchUsd: 950 }), 1053)
    })

    it('does not add a satoshi for an exact integer result', function () {
      assert.equal(computeSatsPerMb({ usdPerMb: 1, bchUsd: 1 }), 100_000_000)
    })

    it('handles tiny BCH prices with exact decimal arithmetic', function () {
      // 0.01 / 0.0001 = 100 exactly; a float implementation may produce
      // 100.00000000000001 and ceil to one extra satoshi.
      assert.equal(computeSatsPerMb({ usdPerMb: 0.01, bchUsd: 0.0001 }), 10_000_000_000)
    })

    it('defaults USD/MB to 0.01', function () {
      assert.equal(computeSatsPerMb({ bchUsd: 950 }), computeSatsPerMb({ usdPerMb: 0.01, bchUsd: 950 }))
    })

    it('allows a zero USD target', function () {
      assert.equal(computeSatsPerMb({ usdPerMb: 0, bchUsd: 950 }), 0)
    })

    it('rejects missing, zero, negative, or non-finite BCH prices', function () {
      assert.throws(() => computeSatsPerMb({}), (err) => err.code === 'PRICING_BAD_INPUT')
      assert.throws(() => computeSatsPerMb({ bchUsd: 0 }), (err) => err.code === 'PRICING_BAD_INPUT')
      assert.throws(() => computeSatsPerMb({ bchUsd: -1 }), (err) => err.code === 'PRICING_BAD_INPUT')
      assert.throws(() => computeSatsPerMb({ bchUsd: NaN }), (err) => err.code === 'PRICING_BAD_INPUT')
      assert.throws(() => computeSatsPerMb({ bchUsd: Infinity }), (err) => err.code === 'PRICING_BAD_INPUT')
    })

    it('rejects non-finite or negative USD inputs', function () {
      assert.throws(() => computeSatsPerMb({ usdPerMb: NaN, bchUsd: 1 }), (err) => err.code === 'PRICING_BAD_INPUT')
      assert.throws(() => computeSatsPerMb({ usdPerMb: Infinity, bchUsd: 1 }), (err) => err.code === 'PRICING_BAD_INPUT')
      assert.throws(() => computeSatsPerMb({ usdPerMb: -0.01, bchUsd: 1 }), (err) => err.code === 'PRICING_BAD_INPUT')
    })
  })

  describe('requiredSats', function () {
    it('is zero for an empty file', function () {
      assert.equal(requiredSats({ fileSizeBytes: 0, satsPerMb: 5084 }), 0)
    })

    it('rounds a single byte up to one satoshi', function () {
      assert.equal(requiredSats({ fileSizeBytes: 1, satsPerMb: 5084 }), 1)
    })

    it('is exact at one megabyte', function () {
      assert.equal(requiredSats({ fileSizeBytes: 1_000_000, satsPerMb: 5084 }), 5084)
    })

    it('handles the documented 100 KB dust sanity case', function () {
      // ceil(0.1 * 5084) = 509. Pin-service then floors BCH payments at 546.
      assert.equal(requiredSats({ fileSizeBytes: 100_000, satsPerMb: 5084 }), 509)
    })

    it('rounds fractional megabytes up', function () {
      assert.equal(requiredSats({ fileSizeBytes: 1_500_000, satsPerMb: 1000 }), 1500)
      assert.equal(requiredSats({ fileSizeBytes: 1_000_001, satsPerMb: 1000 }), 1001)
    })

    it('stays exact for bigint-sized inputs', function () {
      const fileSizeBytes = 9_007_199_254_740_993n // > Number.MAX_SAFE_INTEGER
      assert.equal(
        requiredSats({ fileSizeBytes, satsPerMb: 1_000_000n }),
        fileSizeBytes
      )
    })

    it('accepts decimal strings for large on-chain values', function () {
      assert.equal(
        requiredSats({ fileSizeBytes: '1000000000000', satsPerMb: '2000' }),
        2_000_000_000
      )
    })

    it('rejects negative, fractional, or unsafe inputs', function () {
      assert.throws(() => requiredSats({ fileSizeBytes: -1, satsPerMb: 1 }), (err) => err.code === 'PRICING_BAD_INPUT')
      assert.throws(() => requiredSats({ fileSizeBytes: 1.5, satsPerMb: 1 }), (err) => err.code === 'PRICING_BAD_INPUT')
      assert.throws(() => requiredSats({ fileSizeBytes: 1, satsPerMb: -1 }), (err) => err.code === 'PRICING_BAD_INPUT')
      assert.throws(() => requiredSats({ fileSizeBytes: 1, satsPerMb: 1.5 }), (err) => err.code === 'PRICING_BAD_INPUT')
    })
  })
})
