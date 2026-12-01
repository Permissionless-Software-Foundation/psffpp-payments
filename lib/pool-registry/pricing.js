/*
  Pool-registry pricing helpers.

  Two separate concerns:
    - computeSatsPerMb(): ops convenience, USD/MB + BCH/USD spot -> integer sats/MB.
    - requiredSats(): validation/sync math, file size + epoch rate -> required sats.

  Both round UP. The pin-service applies its own dust floor (546 sats) for BCH
  payments; that policy is deliberately not baked into this library.
*/

const SATOSHIS_PER_BCH = 100_000_000n
const BYTES_PER_MB = 1_000_000n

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
  Required sats for a file at an epoch's satsPerMb rate:
    ceil(fileSizeBytes / 1e6 * satsPerMb)

  Uses BigInt internally so very large file sizes/rates do not lose precision.
*/
function requiredSats ({ fileSizeBytes, satsPerMb } = {}) {
  const bytes = toNonNegativeInteger(fileSizeBytes, 'fileSizeBytes')
  const rate = toNonNegativeInteger(satsPerMb, 'satsPerMb')
  return normalizeResult(ceilDiv(bytes * rate, BYTES_PER_MB))
}

export {
  SATOSHIS_PER_BCH,
  BYTES_PER_MB,
  computeSatsPerMb,
  requiredSats
}

export default {
  computeSatsPerMb,
  requiredSats
}
