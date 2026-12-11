/*
  Pool-registry pricing helpers.

  requiredSats() is the single normative implementation of the PS010 §3.2/§3.3
  required-amount rule:

    requiredSats({ fileSizeBytes, satsPerMb }) =
      max( ceil(fileSizeBytes * satsPerMb / 1e6),  // metered charge
           ceil(satsPerMb / 10),                    // 100 KB minimum charge
           546 )                                     // BCH network dust bound

  The pin-service imports this definition; clients and validators MUST NOT
  re-derive or add floors of their own, and the pin-service MUST NOT re-derive
  a floor from fileSizeBytes. computeSatsPerMb() is an ops convenience for
  deriving an integer epoch rate and deliberately does not interact with
  requiredSats().

  The 546-sat dust bound is normative PS010 §3.3 (amended 2026-12-11,
  specifications PR #12): an output below the BCH dust limit cannot be
  relayed, so the price can never fall below it. See docs/required-sats.md.
*/

const SATOSHIS_PER_BCH = 100_000_000n
const BYTES_PER_MB = 1_000_000n

// The locked minimum charge, expressed in bytes: 100 KB (PS010 §3.2/§3.3).
const MIN_CHARGE_BYTES = 100_000

// BCH network dust limit: outputs below this cannot be relayed (PS010 §3.3).
const DUST_SATS = 546n

// satsPerMb divisor for the 100 KB minimum charge: 1e6 / 1e5 = 10.
const MIN_CHARGE_DIVISOR = BYTES_PER_MB / BigInt(MIN_CHARGE_BYTES)

function pricingError (code, message) {
  const err = new Error(message)
  err.code = code
  return err
}

// Exact decimal -> rational conversion. Avoids float artefacts such as
// 0.01 / 0.0001 = 100.00000000000001 becoming one extra satoshi.
function numberToFraction (value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw pricingError('PRICING_BAD_INPUT', `${name} must be a finite number`)
  }
  if (value < 0) {
    throw pricingError('PRICING_BAD_INPUT', `${name} must be non-negative`)
  }

  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/.exec(String(value).toLowerCase())
  if (!match) {
    throw pricingError('PRICING_BAD_INPUT', `${name} could not be parsed as a decimal number`)
  }

  const integerPart = match[1]
  const fractionPart = match[2] || ''
  const exponent = Number(match[3] || 0)
  const digits = BigInt(integerPart + fractionPart)
  const scale = exponent - fractionPart.length

  if (scale >= 0) {
    return { numerator: digits * 10n ** BigInt(scale), denominator: 1n }
  }
  return { numerator: digits, denominator: 10n ** BigInt(-scale) }
}

function ceilDiv (numerator, denominator) {
  if (denominator === 0n) throw pricingError('PRICING_BAD_INPUT', 'division by zero')
  if (numerator <= 0n) return 0n
  return (numerator + denominator - 1n) / denominator
}

function maxBigInt (a, b) {
  return a > b ? a : b
}

function toNonNegativeInteger (value, name) {
  if (typeof value === 'bigint') {
    if (value < 0n) throw pricingError('PRICING_BAD_INPUT', `${name} must be non-negative`)
    return value
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw pricingError('PRICING_BAD_INPUT', `${name} must be a non-negative safe integer`)
    }
    return BigInt(value)
  }
  if (typeof value === 'string' && /^[0-9]+$/.test(value)) {
    return BigInt(value)
  }
  throw pricingError('PRICING_BAD_INPUT', `${name} must be a non-negative integer, decimal string, or BigInt`)
}

function normalizeResult (big) {
  return big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : big
}

/*
  convert USD/MB and BCH/USD into an integer satoshi-per-megabyte rate.

  Ops convenience only: this derives an epoch rate and does not apply, or
  otherwise interact with, the requiredSats() rules. Validation always uses
  the on-chain epoch rate.

  Example: { usdPerMb: 0.01, bchUsd: 950 } -> 1053 (ceil, never undercharge).
*/
function computeSatsPerMb ({ usdPerMb = 0.01, bchUsd } = {}) {
  if (bchUsd === undefined || bchUsd === null) {
    throw pricingError('PRICING_BAD_INPUT', 'bchUsd is required')
  }

  const usd = numberToFraction(usdPerMb, 'usdPerMb')
  const bch = numberToFraction(bchUsd, 'bchUsd')

  if (bch.numerator === 0n) {
    throw pricingError('PRICING_BAD_INPUT', 'bchUsd must be greater than zero')
  }

  const numerator = usd.numerator * bch.denominator * SATOSHIS_PER_BCH
  const denominator = usd.denominator * bch.numerator

  return normalizeResult(ceilDiv(numerator, denominator))
}

/*
  Required sats for a file at an epoch's satsPerMb rate (PS010 §3.2/§3.3):
    max(ceil(fileSizeBytes * satsPerMb / 1e6), ceil(satsPerMb / 10), 546)

  The metered charge multiplies before dividing, so an exact 100 KB file at
  2000 sats/MB is 200 sats rather than a 201-sat float artefact. Uses BigInt
  internally so very large file sizes/rates do not lose precision.

  A zero rate yields zero, leaving callers free to reject it under their own
  policy; the dust bound does not apply to a zero rate (there is no price to
  round up, and it must stay possible to express "no charge").
  Non-finite/negative inputs still throw.
*/
function requiredSats ({ fileSizeBytes, satsPerMb } = {}) {
  const bytes = toNonNegativeInteger(fileSizeBytes, 'fileSizeBytes')
  const rate = toNonNegativeInteger(satsPerMb, 'satsPerMb')

  // Zero rate: no charge, so the dust floor must not manufacture a price.
  if (rate === 0n) return 0

  const meteredSats = ceilDiv(bytes * rate, BYTES_PER_MB)
  const floorSats = ceilDiv(rate, MIN_CHARGE_DIVISOR)

  return normalizeResult(maxBigInt(meteredSats, maxBigInt(floorSats, DUST_SATS)))
}

export {
  SATOSHIS_PER_BCH,
  BYTES_PER_MB,
  MIN_CHARGE_BYTES,
  DUST_SATS,
  computeSatsPerMb,
  requiredSats
}

export default {
  MIN_CHARGE_BYTES,
  DUST_SATS,
  computeSatsPerMb,
  requiredSats
}
