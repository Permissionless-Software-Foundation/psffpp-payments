#!/usr/bin/env node
/**
 * Ops helper: convert a target USD/MB price and a BCH/USD spot price into an
 * integer satoshi-per-megabyte registry rate. Always rounds UP.
 *
 * Usage:
 *   node scripts/compute-sats-per-mb.mjs --usd-per-mb 0.01 --bch-usd 950
 *   node scripts/compute-sats-per-mb.mjs 0.01 950
 *   node scripts/compute-sats-per-mb.mjs --bch-usd 950
 *
 * --usd-per-mb defaults to 0.01. --bch-usd is required (no live oracle here).
 * This is an ops convenience only; validation uses the on-chain epoch rate.
 */
import { computeSatsPerMb } from '../lib/pool-registry/index.js'

function parseArgs (argv) {
  const args = { usdPerMb: 0.01, bchUsd: null, help: false }
  const positionals = []

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--help' || a === '-h') args.help = true
    else if (a === '--usd-per-mb') args.usdPerMb = Number(argv[++i])
    else if (a === '--bch-usd') args.bchUsd = Number(argv[++i])
    else if (a.startsWith('-')) throw new Error(`Unknown flag: ${a}`)
    else positionals.push(a)
  }

  if (args.help) return args

  if (positionals.length === 1) {
    args.bchUsd = Number(positionals[0])
  } else if (positionals.length === 2) {
    args.usdPerMb = Number(positionals[0])
    args.bchUsd = Number(positionals[1])
  } else if (positionals.length > 2) {
    throw new Error('Expected at most 2 positional args: [usdPerMb] <bchUsd>')
  }

  if (args.bchUsd === null) {
    throw new Error('--bch-usd <price> is required (or pass it as a positional arg)')
  }
  return args
}

function stringifyJson (value) {
  return JSON.stringify(value, (key, item) => (typeof item === 'bigint' ? item.toString() : item), 2)
}

function main () {
  const args = parseArgs(process.argv.slice(2))

  if (args.help) {
    console.log(`compute-sats-per-mb — USD/MB + BCH/USD -> integer sats/MB (round up)

Usage:
  node scripts/compute-sats-per-mb.mjs --usd-per-mb 0.01 --bch-usd 950
  node scripts/compute-sats-per-mb.mjs 0.01 950

Options:
  --usd-per-mb <usd>   Target price per megabyte (default 0.01)
  --bch-usd <usd>      BCH/USD spot price (required)
  --help               Show this help

Output: JSON with the integer satsPerMb, plus a one-line explanation.
`)
    return
  }

  const satsPerMb = computeSatsPerMb({
    usdPerMb: args.usdPerMb,
    bchUsd: args.bchUsd
  })

  const satsPerKb = Math.ceil(Number(satsPerMb) / 1000)

  console.log(stringifyJson({
    usdPerMb: args.usdPerMb,
    bchUsd: args.bchUsd,
    satsPerMb,
    satsPerKb
  }))
  console.log(
    `${args.usdPerMb} USD/MB at ${args.bchUsd} USD/BCH = ${satsPerMb} sats/MB (rounded up; ${satsPerKb} sats/KB upper bound)`
  )
}

try {
  main()
} catch (err) {
  console.error(`compute-sats-per-mb: ${err.message}`)
  process.exit(1)
}
