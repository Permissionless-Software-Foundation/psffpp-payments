import assert from 'node:assert/strict'
import * as pricing from '../lib/pool-registry/pricing.js'
import {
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

  describe('requiredSats (PS010 §3.2/§3.3)', function () {
    it('exports the 100 KB minimum-charge threshold and the dust bound', function () {
      assert.equal(MIN_CHARGE_BYTES, 100_000)
      assert.equal(pricing.DUST_SATS, 546n)
    })

    it('applies the dust bound at the 0.1 MB floor', function () {
      // metered 200, floor 200, dust 546 -> 546.
      assert.equal(requiredSats({ fileSizeBytes: 100_000, satsPerMb: 2000 }), 546)
    })

    it('floors a 90 KB file at 546 sats (dust bound)', function () {
      // metered ceil(90000 * 2000 / 1e6) = 180; floor ceil(0.1 * 2000) = 200; dust 546.
      assert.equal(requiredSats({ fileSizeBytes: 90_000, satsPerMb: 2000 }), 546)
    })

    it('floors a 1-byte file at 546 sats (dust bound)', function () {
      // metered ceil(1 * 2000 / 1e6) = 1; floor ceil(0.1 * 2000) = 200; dust 546.
      assert.equal(requiredSats({ fileSizeBytes: 1, satsPerMb: 2000 }), 546)
    })

    it('floors an empty file at 546 sats (dust bound)', function () {
      assert.equal(requiredSats({ fileSizeBytes: 0, satsPerMb: 2000 }), 546)
    })

    it('lets the metered charge win at exactly 1 MB and 2000 sats/MB', function () {
      assert.equal(requiredSats({ fileSizeBytes: 1_000_000, satsPerMb: 2000 }), 2000)
    })

    it('lets the 100 KB minimum win above the dust bound (1000 sats)', function () {
      // Tiny file at 10000 sats/MB: metered 1; 100 KB floor 1000; dust 546 -> 1000.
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

    it('returns 0 for a zero rate so callers can apply their own rejection policy', function () {
      assert.equal(requiredSats({ fileSizeBytes: 0, satsPerMb: 0 }), 0)
      assert.equal(requiredSats({ fileSizeBytes: 1, satsPerMb: 0 }), 0)
      assert.equal(requiredSats({ fileSizeBytes: '1000000', satsPerMb: '0' }), 0)
    })

    it('applies the dust bound inside requiredSats() (PS010 §3.3)', function () {
      // The 546-sat bound is normative and lives in this function; callers must
      // not re-derive it from fileSizeBytes.
      assert.equal(requiredSats({ fileSizeBytes: 90_000, satsPerMb: 2000 }), 546)
      assert.equal(pricing.DUST_SATS, 546n)
    })

    it('rejects negative, fractional, or unsafe inputs', function () {
      assert.throws(() => requiredSats({ fileSizeBytes: -1, satsPerMb: 1 }), (err) => err.code === 'PRICING_BAD_INPUT')
      assert.throws(() => requiredSats({ fileSizeBytes: 1.5, satsPerMb: 1 }), (err) => err.code === 'PRICING_BAD_INPUT')
      assert.throws(() => requiredSats({ fileSizeBytes: 1, satsPerMb: -1 }), (err) => err.code === 'PRICING_BAD_INPUT')
      assert.throws(() => requiredSats({ fileSizeBytes: 1, satsPerMb: 1.5 }), (err) => err.code === 'PRICING_BAD_INPUT')
    })

    it('rejects non-finite inputs', function () {
      assert.throws(() => requiredSats({ fileSizeBytes: NaN, satsPerMb: 1 }), (err) => err.code === 'PRICING_BAD_INPUT')
      assert.throws(() => requiredSats({ fileSizeBytes: Infinity, satsPerMb: 1 }), (err) => err.code === 'PRICING_BAD_INPUT')
      assert.throws(() => requiredSats({ fileSizeBytes: 1, satsPerMb: NaN }), (err) => err.code === 'PRICING_BAD_INPUT')
      assert.throws(() => requiredSats({ fileSizeBytes: 1, satsPerMb: Infinity }), (err) => err.code === 'PRICING_BAD_INPUT')
    })
  })
})
