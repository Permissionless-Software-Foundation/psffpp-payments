import assert from 'node:assert/strict'
import {
  DUST_SATS,
  MIN_CHARGE_BYTES,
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
    it('exports the normative floors', function () {
      assert.equal(MIN_CHARGE_BYTES, 100_000)
      assert.equal(DUST_SATS, 546)
    })

    it('floors an empty file at the dust limit', function () {
      assert.equal(requiredSats({ fileSizeBytes: 0, satsPerMb: 2000 }), 546)
    })

    it('floors a single byte at the dust limit', function () {
      assert.equal(requiredSats({ fileSizeBytes: 1, satsPerMb: 2000 }), 546)
    })

    it('floors 10 KB at 2000 sats/MB to dust', function () {
      // metered ceil(10000 * 2000 / 1e6) = 20; floor max(200, 546) = 546.
      assert.equal(requiredSats({ fileSizeBytes: 10_000, satsPerMb: 2000 }), 546)
    })

    it('floors 100 KB at 2000 sats/MB to dust', function () {
      // metered 200; 100 KB floor 200; dust floor 546 wins.
      assert.equal(requiredSats({ fileSizeBytes: 100_000, satsPerMb: 2000 }), 546)
    })

    it('floors 100 KB at 5084 sats/MB to dust', function () {
      // metered ceil(0.1 * 5084) = 509; 100 KB floor 509; dust floor 546 wins.
      assert.equal(requiredSats({ fileSizeBytes: 100_000, satsPerMb: 5084 }), 546)
    })

    it('lets the metered charge win at exactly 1 MB and 2000 sats/MB', function () {
      // metered 2000; floor max(200, 546) = 546.
      assert.equal(requiredSats({ fileSizeBytes: 1_000_000, satsPerMb: 2000 }), 2000)
    })

    it('applies the 100 KB minimum above the dust limit', function () {
      // Tiny file at 10000 sats/MB: metered 1; 100 KB floor 1000 beats dust.
      assert.equal(requiredSats({ fileSizeBytes: 1, satsPerMb: 10_000 }), 1000)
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

    it('rejects non-finite or non-positive rates', function () {
      assert.throws(() => requiredSats({ fileSizeBytes: NaN, satsPerMb: 1 }), (err) => err.code === 'PRICING_BAD_INPUT')
      assert.throws(() => requiredSats({ fileSizeBytes: Infinity, satsPerMb: 1 }), (err) => err.code === 'PRICING_BAD_INPUT')
      assert.throws(() => requiredSats({ fileSizeBytes: 1, satsPerMb: 0 }), (err) => err.code === 'PRICING_BAD_INPUT')
      assert.throws(() => requiredSats({ fileSizeBytes: 1, satsPerMb: NaN }), (err) => err.code === 'PRICING_BAD_INPUT')
      assert.throws(() => requiredSats({ fileSizeBytes: 1, satsPerMb: Infinity }), (err) => err.code === 'PRICING_BAD_INPUT')
    })
  })
})
