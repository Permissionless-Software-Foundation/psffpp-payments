#!/usr/bin/env node
/**
 * Announce a PSP1 pool-registry epoch.
 *
 * DEFAULT MODE IS DRY RUN. It builds the OP_RETURN, decodes it back, and prints
 * the fee/txid it *would* broadcast. Pass --broadcast to send.
 *
 * The interim controller signs with the WIF in POOL_REGISTRY_CONTROLLER_WIF.
 * The WIF is never accepted as a flag, never logged, and never written to disk.
 *
 * Long-term this is replaced by the council PS009 v2 approval flow
 * (psf-multisig-approval v3). This CLI only covers the bootstrap tier.
 *
 * Usage:
 *   POOL_REGISTRY_CONTROLLER_WIF=... \
 *     node scripts/announce-registry.mjs \
 *       --config config/deploy.mainnet.json \
 *       --sats-per-mb 2000 \
 *       --prev-txid <64-hex> \
 *       [--valid-from-height 920000] [--fee-rate 1] [--broadcast]
 *
 *   node scripts/announce-registry.mjs --pool-address bitcoincash:... \
 *       --sats-per-mb 2000 --genesis
 *
 * Docs: docs/infra-changes.md §"Protocol: Pool registry OP_RETURN (frozen)"
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  HashType,
  Network,
  SignatureAlgorithm,
  SignatureTemplate,
  TransactionBuilder
} from 'cashscript'
import {
  binToHex,
  decodeCashAddress,
  decodePrivateKeyWif,
  decodeTransaction,
  privateKeyToP2pkhCashAddress
} from '@bitauth/libauth'
import {
  ZERO_TXID,
  decodeAnnouncement,
  encodeAnnouncement
} from '../lib/pool-registry/index.js'
import {
  createProvider,
  hexToBin,
  loadDeployConfig,
  root
} from './lib.mjs'

const DEFAULT_FEE_RATE = 1

// BCH standard dust limit. This is a network/relay bound applied to the change
// output and, in pin-service, on top of requiredSats() — it is NOT part of the
// PS010 §3.2 pricing formula. See docs/required-sats.md.
const DUST_SATS = 546

const SIGHASH = HashType.SIGHASH_ALL | HashType.SIGHASH_UTXOS
const CASHSCRIPT_NETWORKS = Object.values(Network)
const NETWORK_ALIASES = { testnet: Network.TESTNET4 }
const ANNOUNCEMENT_FIELDS = [
  'lokad',
  'version',
  'poolCashAddr',
  'validFromHeight',
  'satsPerMb',
  'prevRegistryTxid'
]

function parseUint (value, name) {
  if (!/^[0-9]+$/.test(String(value))) {
    throw new Error(`${name} must be a non-negative integer`)
  }
  const big = BigInt(value)
  return big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : big
}

function parseArgs (argv) {
  const args = {
    configPath: null,
    poolAddress: null,
    satsPerMb: null,
    validFromHeight: null,
    prevTxid: null,
    genesis: false,
    broadcast: false,
    feeRate: DEFAULT_FEE_RATE,
    help: false
  }

  const positionals = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--help' || a === '-h') args.help = true
    else if (a === '--broadcast') args.broadcast = true
    else if (a === '--genesis') args.genesis = true
    else if (a === '--config') args.configPath = argv[++i]
    else if (a === '--pool-address') args.poolAddress = argv[++i]
    else if (a === '--sats-per-mb') args.satsPerMb = argv[++i]
    else if (a === '--valid-from-height') args.validFromHeight = argv[++i]
    else if (a === '--prev-txid') args.prevTxid = argv[++i]
    else if (a === '--fee-rate') args.feeRate = Number(argv[++i])
    else if (a.startsWith('-')) throw new Error(`Unknown flag: ${a}`)
    else positionals.push(a)
  }

  if (positionals[0]) args.configPath = positionals[0]

  if (args.help) return args

  if (args.satsPerMb === null) {
    throw new Error('--sats-per-mb <integer> is required (no live oracle in this CLI)')
  }
  args.satsPerMb = parseUint(args.satsPerMb, '--sats-per-mb')

  if (args.validFromHeight !== null) {
    args.validFromHeight = parseUint(args.validFromHeight, '--valid-from-height')
  }

  if (args.prevTxid && args.genesis) {
    throw new Error('Pass only one of --prev-txid or --genesis')
  }
  if (!args.prevTxid && !args.genesis) {
    throw new Error(
      'Registry chain link is required: pass --prev-txid <previous announcement txid> or --genesis for the first announcement. ' +
      'Automatic "tip from controller history" discovery is not implemented in this CLI.'
    )
  }
  if (args.genesis) args.prevTxid = ZERO_TXID

  if (!Number.isFinite(args.feeRate) || args.feeRate < 1) {
    throw new Error('--fee-rate must be at least 1 sat/byte; rates below 1 are not relayable')
  }

  return args
}

function helpText () {
  return `announce-registry — build/broadcast a PSP1 pool-registry announcement

DEFAULT IS DRY RUN. Nothing is broadcast unless --broadcast is passed.

Required (unless --help):
  --sats-per-mb <int>       Required epoch rate, satoshis per megabyte
  --prev-txid <64-hex>      Previous registry announcement txid
    OR --genesis            Use 32 zero bytes (first announcement)
  --pool-address <cashaddr> Optional; otherwise poolAddress from --config.
                            Must be a P2SH32 (p-address) pool deposit address.
  --config <path>           Default: newest deployments/*.json, else
                            config/deploy.mainnet.json

Optional:
  --valid-from-height <int> Default: current chain height + 1
  --fee-rate <sats/byte>    Default: ${DEFAULT_FEE_RATE}; minimum 1 (sub-1 rates
                            are not relayable)
  --broadcast               Actually sign and broadcast (requires WIF)

Controller key:
  WIF is read ONLY from env POOL_REGISTRY_CONTROLLER_WIF. It is never a CLI
  flag and is never printed. Only the derived controller cashaddr is shown.

Chain rule:
  prevRegistryTxid must equal the previous accepted announcement's txid, or
  all-zero bytes for genesis. The authority (interim controller now, council
  PS009 v2 later) signs vout[0]; pin-service enforces no forks/gaps.

Examples:
  node scripts/announce-registry.mjs --config config/deploy.mainnet.json \\
    --sats-per-mb 2000 --prev-txid <txid>

  POOL_REGISTRY_CONTROLLER_WIF=<wif> \\
    node scripts/announce-registry.mjs --config config/deploy.mainnet.json \\
    --sats-per-mb 2000 --genesis --broadcast

This is the interim bootstrap path. The normative long-term flow is a council
n-of-m PS009 v2 approval (psf-multisig-approval v3).
`
}

function prefixForNetwork (network) {
  return network === Network.MAINNET ? 'bitcoincash' : 'bchtest'
}

/*
  CashScript uses mainnet/testnet3/testnet4/chipnet/mocknet/regtest. The old
  generic "testnet" name (and a bchtest: address with no config network) maps
  explicitly to testnet4, the current testnet; any other value is rejected with
  the accepted list rather than passed to ElectrumNetworkProvider to throw.
*/
function resolveNetwork (network) {
  if (network === undefined || network === null || network === '') return Network.MAINNET
  const normalized = String(network).toLowerCase()
  if (CASHSCRIPT_NETWORKS.includes(normalized)) return normalized
  if (normalized in NETWORK_ALIASES) return NETWORK_ALIASES[normalized]
  throw new Error(
    `Unsupported network: ${network}. Accepted CashScript networks: ${CASHSCRIPT_NETWORKS.join(', ')} ` +
    `(legacy alias: testnet -> ${NETWORK_ALIASES.testnet})`
  )
}

function networkForAddress (address) {
  const lower = String(address).toLowerCase()
  if (lower.startsWith('bchtest:')) return Network.TESTNET4
  if (lower.startsWith('bitcoincash:')) return Network.MAINNET
  throw new Error(`Unsupported pool address prefix: ${address} (expected bitcoincash: or bchtest:)`)
}

/*
  The codec keeps the reference codec's prefix-only leniency. The CLI is
  stricter: a pool deposit address is a CashScript P2SH32 contract, so it must
  be a p-address with a 32-byte payload.
*/
function validatePoolDepositAddress (poolCashAddr) {
  if (typeof poolCashAddr !== 'string') {
    throw new Error('Pool deposit address must be a P2SH32 cashaddr string')
  }
  const decoded = decodeCashAddress(poolCashAddr)
  if (typeof decoded === 'string') {
    throw new Error(`Invalid pool deposit address ${poolCashAddr}: ${decoded}`)
  }
  if (decoded.type !== 'p2sh' || decoded.payload.length !== 32) {
    throw new Error(
      'Pool deposit address must be a P2SH32 p-address with a 32-byte payload; ' +
      `got ${decoded.type} with a ${decoded.payload.length}-byte payload: ${poolCashAddr}`
    )
  }
  return decoded
}

function findNewestDeployment () {
  const dir = join(root, 'deployments')
  if (!existsSync(dir)) return null
  const records = readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => {
      const path = join(dir, name)
      return { path, mtimeMs: statSync(path).mtimeMs }
    })
  if (records.length === 0) return null
  records.sort((a, b) => b.mtimeMs - a.mtimeMs || b.path.localeCompare(a.path))
  return records[0].path
}

function normalizeControllerKey (controllerKey) {
  if (typeof controllerKey === 'string') {
    const decoded = decodePrivateKeyWif(controllerKey)
    if (typeof decoded === 'string') {
      throw new Error('Invalid POOL_REGISTRY_CONTROLLER_WIF (could not decode WIF)')
    }
    return decoded.privateKey
  }
  if (controllerKey instanceof Uint8Array) return controllerKey
  throw new Error('Controller key is required (WIF string or 32-byte private key)')
}

function deriveControllerAddress (privateKey, network) {
  const result = privateKeyToP2pkhCashAddress({
    privateKey,
    prefix: prefixForNetwork(network),
    throwErrors: true
  })
  return typeof result === 'string' ? result : result.address
}

function txidFromHex (hex) {
  const first = createHash('sha256').update(Buffer.from(hex, 'hex')).digest()
  return createHash('sha256').update(first).digest().reverse().toString('hex')
}

/*
  Build and sign (but do not broadcast) an announcement funding transaction:

    vout[0] = PSP1 OP_RETURN, 0 sats
    vout[1] = BCH change back to the controller

  Exported for tests. Always give it a MockNetworkProvider in the test suite.
*/
async function buildAnnouncementTransaction ({
  provider,
  controllerKey,
  controllerAddress = null,
  poolCashAddr,
  validFromHeight,
  satsPerMb,
  prevRegistryTxid = ZERO_TXID,
  feeRate = DEFAULT_FEE_RATE
}) {
  validatePoolDepositAddress(poolCashAddr)

  const announcement = encodeAnnouncement({
    poolCashAddr,
    validFromHeight,
    satsPerMb,
    prevRegistryTxid
  })

  const privateKey = normalizeControllerKey(controllerKey)
  const network = provider.network || Network.MAINNET
  const address = controllerAddress || deriveControllerAddress(privateKey, network)
  const template = new SignatureTemplate(privateKey, SIGHASH, SignatureAlgorithm.ECDSA)

  const allUtxos = await provider.getUtxos(address)
  const utxos = allUtxos
    .filter((utxo) => !utxo.token)
    .sort((a, b) => (a.satoshis === b.satoshis ? 0 : (a.satoshis < b.satoshis ? 1 : -1)))

  if (utxos.length === 0) {
    throw new Error(`No BCH UTXOs at controller address ${address}; fund it before announcing`)
  }

  let lastError = null

  // Add largest coins first until the change output clears dust.
  for (let count = 1; count <= utxos.length; count++) {
    const selected = utxos.slice(0, count)
    const builder = new TransactionBuilder({ provider })
    for (const utxo of selected) {
      builder.addInput(utxo, template.unlockP2PKH())
    }
    builder.addOutput({ to: hexToBin(announcement.scriptHex), amount: 0n })

    try {
      builder.addBchChangeOutputIfNeeded({ to: address, feeRate })
      if (builder.outputs.length !== 2) {
        lastError = new Error('change after fee would be dust; add funds or lower --fee-rate')
        continue
      }

      // CashScript estimates the change fee before the change output exists, so
      // the final signature can be a byte or two longer than the estimate. Recheck
      // against the signed transaction size and shave any shortfall off change.
      let feeSats
      for (let attempt = 0; attempt < 10; attempt++) {
        const txSize = builder.getTransactionSize()
        const requiredFee = BigInt(Math.ceil(feeRate * Number(txSize)))
        const inputSats = selected.reduce((sum, utxo) => sum + utxo.satoshis, 0n)
        const outputSats = builder.outputs.reduce((sum, output) => sum + output.amount, 0n)
        feeSats = inputSats - outputSats

        if (feeSats >= requiredFee) break

        if (attempt === 9) {
          throw new Error('could not settle a fee at the configured rate; lower --fee-rate')
        }

        const change = builder.outputs[1]
        const shortfall = requiredFee - feeSats
        if (change.amount - shortfall < BigInt(DUST_SATS)) {
          throw new Error('change after fee would be dust; add funds or lower --fee-rate')
        }
        change.amount -= shortfall
      }

      const txHex = builder.build()
      return {
        scriptHex: announcement.scriptHex,
        fields: decodeAnnouncement(announcement.scriptHex),
        controllerAddress: address,
        txid: txidFromHex(txHex),
        txHex,
        feeSats,
        feeRate,
        inputCount: selected.length,
        inSum: selected.reduce((sum, utxo) => sum + utxo.satoshis, 0n),
        changeSats: builder.outputs[1].amount,
        inputs: selected.map((utxo) => ({
          txid: utxo.txid,
          vout: utxo.vout,
          satoshis: utxo.satoshis
        }))
      }
    } catch (err) {
      lastError = err
    }
  }

  throw new Error(`Could not build announcement transaction: ${lastError ? lastError.message : 'unknown error'}`)
}

function fieldsFromAnnouncement (announcement) {
  return {
    lokad: announcement.lokad,
    version: announcement.version,
    poolCashAddr: announcement.poolCashAddr,
    validFromHeight: announcement.validFromHeight,
    satsPerMb: announcement.satsPerMb,
    prevRegistryTxid: announcement.prevRegistryTxid
  }
}

function stringifyJson (value) {
  return JSON.stringify(value, (key, item) => (typeof item === 'bigint' ? item.toString() : item), 2)
}

/*
  Last line of defence before broadcasting: the signed tx must carry exactly
  the announced script, decode back to the same printed fields, and use the
  prefix implied by the resolved network. Any mismatch aborts the broadcast.
*/
function verifyAnnouncementTransaction ({ txHex, scriptHex, fields, network }) {
  let decodedTx
  try {
    decodedTx = decodeTransaction(hexToBin(txHex))
  } catch (err) {
    throw new Error(`Refusing to broadcast: built transaction does not decode (${err.message})`)
  }
  if (typeof decodedTx === 'string') {
    throw new Error(`Refusing to broadcast: built transaction does not decode (${decodedTx})`)
  }

  const vout0 = Array.isArray(decodedTx.outputs) ? decodedTx.outputs[0] : null
  if (!vout0) throw new Error('Refusing to broadcast: built transaction has no vout[0]')
  if (vout0.valueSatoshis !== 0n) {
    throw new Error(`Refusing to broadcast: vout[0] must be a zero-sat OP_RETURN, got ${vout0.valueSatoshis} sats`)
  }

  const vout0Hex = binToHex(vout0.lockingBytecode).toLowerCase()
  if (vout0Hex !== scriptHex.toLowerCase()) {
    throw new Error('Refusing to broadcast: built transaction vout[0] does not match the announced PSP1 script')
  }

  const decodedFields = decodeAnnouncement(vout0Hex)
  if (!decodedFields) {
    throw new Error('Refusing to broadcast: vout[0] does not decode as a PSP1 announcement')
  }

  for (const field of ANNOUNCEMENT_FIELDS) {
    const actual = String(decodedFields[field])
    const expected = String(fields[field])
    const equal = field === 'prevRegistryTxid'
      ? actual.toLowerCase() === expected.toLowerCase()
      : actual === expected
    if (!equal) {
      throw new Error(`Refusing to broadcast: decoded ${field} (${actual}) does not match announced field (${expected})`)
    }
  }

  const expectedPrefix = prefixForNetwork(network)
  if (!fields.poolCashAddr.startsWith(`${expectedPrefix}:`)) {
    throw new Error(
      `Refusing to broadcast: pool address ${fields.poolCashAddr} does not match network ${network} ` +
      `(expected ${expectedPrefix}: prefix)`
    )
  }

  return decodedFields
}

async function runAnnouncement ({
  argv = process.argv.slice(2),
  env = process.env,
  providerFactory = createProvider,
  log = console.log,
  error = console.error
} = {}) {
  const args = parseArgs(argv)

  if (args.help) {
    log(helpText())
    return null
  }

  let configPath
  if (args.configPath) {
    configPath = resolve(args.configPath)
  } else {
    const newest = findNewestDeployment()
    if (newest) {
      configPath = resolve(newest)
      error(`Using newest deployment record: ${configPath}`)
    } else {
      configPath = join(root, 'config', 'deploy.mainnet.json')
      error(`No deployment record found; using config path: ${configPath}`)
    }
  }

  let cfg = null
  if (existsSync(configPath)) {
    cfg = loadDeployConfig(configPath)
  } else if (!args.poolAddress) {
    // Let loadDeployConfig produce the friendly missing-config error.
    cfg = loadDeployConfig(configPath)
  }

  const poolAddress = args.poolAddress || (cfg && cfg.poolAddress)
  if (!poolAddress) {
    throw new Error('No pool address: pass --pool-address or add "poolAddress" to the deploy config')
  }

  validatePoolDepositAddress(poolAddress)

  if (args.poolAddress && cfg && cfg.poolAddress &&
      args.poolAddress.toLowerCase() !== cfg.poolAddress.toLowerCase()) {
    error(`WARNING: --pool-address ${args.poolAddress} overrides config poolAddress ${cfg.poolAddress}`)
  }

  const network = cfg && cfg.network
    ? resolveNetwork(cfg.network)
    : networkForAddress(poolAddress)

  const expectedPrefix = prefixForNetwork(network)
  if (!poolAddress.startsWith(`${expectedPrefix}:`)) {
    throw new Error(
      `Pool address ${poolAddress} does not match network ${network} (expected ${expectedPrefix}: prefix)`
    )
  }

  let provider = null
  const getProvider = () => {
    if (!provider) provider = providerFactory(network)
    return provider
  }

  let validFromHeight = args.validFromHeight
  if (validFromHeight === null) {
    validFromHeight = (await getProvider().getBlockHeight()) + 1
  }

  const announcement = encodeAnnouncement({
    poolCashAddr: poolAddress,
    validFromHeight,
    satsPerMb: args.satsPerMb,
    prevRegistryTxid: args.prevTxid
  })

  const envWif = env.POOL_REGISTRY_CONTROLLER_WIF
  if (args.broadcast && !envWif) {
    throw new Error('--broadcast requires POOL_REGISTRY_CONTROLLER_WIF in the environment (WIF is never a CLI flag)')
  }

  let built = null
  if (envWif) {
    built = await buildAnnouncementTransaction({
      provider: getProvider(),
      controllerKey: envWif,
      poolCashAddr: poolAddress,
      validFromHeight,
      satsPerMb: args.satsPerMb,
      prevRegistryTxid: args.prevTxid,
      feeRate: args.feeRate
    })
  }

  let txid = built ? built.txid : null
  if (args.broadcast) {
    if (!built) throw new Error('Nothing built to broadcast')
    verifyAnnouncementTransaction({
      txHex: built.txHex,
      scriptHex: announcement.scriptHex,
      fields: fieldsFromAnnouncement(announcement),
      network
    })
    txid = await getProvider().sendRawTransaction(built.txHex)
  }

  const result = {
    broadcast: args.broadcast,
    txid,
    controllerAddress: built ? built.controllerAddress : null,
    fields: fieldsFromAnnouncement(announcement),
    scriptHex: announcement.scriptHex,
    feeSats: built ? built.feeSats : null
  }

  if (!args.broadcast) {
    result.txHex = built ? built.txHex : null
    result.feeRate = args.feeRate
    result.inputCount = built ? built.inputCount : 0
    result.changeSats = built ? built.changeSats : null
  }

  log(stringifyJson(result))

  if (!args.broadcast) {
    const warning = envWif
      ? 'DRY RUN: built and signed locally; nothing broadcast. The printed txHex is fully signed and broadcastable — anyone holding it can broadcast.'
      : 'DRY RUN: no POOL_REGISTRY_CONTROLLER_WIF set, so no funding tx was built; nothing broadcast.'
    error(warning)
    if (built) {
      error(`Would broadcast txid ${built.txid} (fee ${built.feeSats} sats)`)
    }
  } else {
    error(`Broadcast registry announcement ${txid}`)
  }

  return result
}

async function main () {
  await runAnnouncement()
}

const invokedDirectly = process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href

if (invokedDirectly) {
  main().catch((err) => {
    console.error(`announce-registry: ${err.message}`)
    process.exit(1)
  })
}

export {
  DEFAULT_FEE_RATE,
  buildAnnouncementTransaction,
  deriveControllerAddress,
  fieldsFromAnnouncement,
  findNewestDeployment,
  networkForAddress,
  parseArgs,
  resolveNetwork,
  runAnnouncement,
  txidFromHex,
  validatePoolDepositAddress,
  verifyAnnouncementTransaction
}
