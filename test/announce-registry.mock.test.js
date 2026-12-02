import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  Network,
  randomUtxo
} from 'cashscript'
import {
  binToHex,
  decodeTransaction,
  encodeCashAddress,
  encodePrivateKeyWif,
  hexToBin,
  privateKeyToP2pkhCashAddress,
  publicKeyToP2pkhLockingBytecode
} from '@bitauth/libauth'
import {
  decodeAnnouncement
} from '../lib/pool-registry/psp1-codec.js'
import {
  buildAnnouncementTransaction,
  networkForAddress,
  parseArgs,
  resolveNetwork,
  runAnnouncement,
  validatePoolDepositAddress,
  verifyAnnouncementTransaction
} from '../scripts/announce-registry.mjs'
import { createProvider } from '../scripts/lib.mjs'
import {
  makeOperator,
  makeProvider
} from './helpers.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const POOL_ADDRESS = encodeCashAddress({
  payload: new Uint8Array(32).fill(1),
  prefix: 'bitcoincash',
  type: 'p2sh'
}).address
const ZERO_TXID = '0'.repeat(64)

function makeMainnetOperator (label) {
  const operator = makeOperator(label)
  operator.addr = privateKeyToP2pkhCashAddress({
    privateKey: operator.priv,
    prefix: 'bitcoincash',
    throwErrors: true
  }).address
  return operator
}

function makeMainnetProvider () {
  const provider = makeProvider()
  provider.network = Network.MAINNET
  return provider
}

describe('announce-registry (mock network)', function () {
  it('builds vout[0] = PSP1 OP_RETURN and vout[1] = controller change', async function () {
    const provider = makeMainnetProvider()
    const controller = makeMainnetOperator('controller')
    const utxo = provider.addUtxo(controller.addr, randomUtxo({ satoshis: 100_000n }))

    const result = await buildAnnouncementTransaction({
      provider,
      controllerKey: controller.priv,
      controllerAddress: controller.addr,
      poolCashAddr: POOL_ADDRESS,
      validFromHeight: 1234,
      satsPerMb: 2000,
      prevRegistryTxid: ZERO_TXID,
      feeRate: 1
    })

    const decodedTx = decodeTransaction(hexToBin(result.txHex))
    assert.equal(decodedTx.outputs.length, 2)

    // vout[0]: exact PSP1 script, zero value.
    assert.equal(binToHex(decodedTx.outputs[0].lockingBytecode), result.scriptHex)
    assert.equal(decodedTx.outputs[0].valueSatoshis, 0n)

    const decoded = decodeAnnouncement(binToHex(decodedTx.outputs[0].lockingBytecode))
    assert.equal(decoded.poolCashAddr, POOL_ADDRESS)
    assert.equal(decoded.validFromHeight, 1234)
    assert.equal(decoded.satsPerMb, 2000)
    assert.equal(decoded.prevRegistryTxid, ZERO_TXID)
    assert.equal(decoded.scriptHex, result.scriptHex)

    // vout[1]: change back to the controller P2PKH locking bytecode.
    assert.equal(
      binToHex(decodedTx.outputs[1].lockingBytecode),
      binToHex(publicKeyToP2pkhLockingBytecode({ publicKey: controller.pub }))
    )
    assert.equal(result.changeSats, decodedTx.outputs[1].valueSatoshis)
    assert.ok(result.changeSats > 0n)

    // Fee covers at least the configured sat/byte rate over the final size.
    const outSum = decodedTx.outputs.reduce((sum, output) => sum + output.valueSatoshis, 0n)
    const fee = utxo.satoshis - outSum
    const txSize = BigInt(result.txHex.length / 2)
    assert.equal(fee, result.feeSats)
    assert.ok(fee >= txSize, `fee ${fee} should cover ${txSize} bytes at 1 sat/byte`)
    assert.equal(result.txid.length, 64)
    const expectedTxid = createHash('sha256')
      .update(createHash('sha256').update(Buffer.from(result.txHex, 'hex')).digest())
      .digest()
      .reverse()
      .toString('hex')
    assert.equal(result.txid, expectedTxid)
  })

  it('verifies vout[0], decoded fields and address prefix before broadcast', async function () {
    const provider = makeMainnetProvider()
    const controller = makeMainnetOperator('controller-verify')
    provider.addUtxo(controller.addr, randomUtxo({ satoshis: 100_000n }))

    const result = await buildAnnouncementTransaction({
      provider,
      controllerKey: controller.priv,
      controllerAddress: controller.addr,
      poolCashAddr: POOL_ADDRESS,
      validFromHeight: 1234,
      satsPerMb: 2000,
      prevRegistryTxid: ZERO_TXID,
      feeRate: 1
    })

    assert.doesNotThrow(() => verifyAnnouncementTransaction({
      txHex: result.txHex,
      scriptHex: result.scriptHex,
      fields: result.fields
    }))

    assert.throws(
      () => verifyAnnouncementTransaction({
        txHex: result.txHex,
        scriptHex: '6a0400510000',
        fields: result.fields
      }),
      /vout\[0\] does not match/
    )
  })

  it('selects more than one UTXO when a single coin cannot cover fee + change', async function () {
    const provider = makeMainnetProvider()
    const controller = makeMainnetOperator('controller-small-coins')
    provider.addUtxo(controller.addr, randomUtxo({ satoshis: 600n }))
    provider.addUtxo(controller.addr, randomUtxo({ satoshis: 700n }))

    const result = await buildAnnouncementTransaction({
      provider,
      controllerKey: controller.priv,
      controllerAddress: controller.addr,
      poolCashAddr: POOL_ADDRESS,
      validFromHeight: 1,
      satsPerMb: 1,
      prevRegistryTxid: ZERO_TXID,
      feeRate: 1
    })

    assert.equal(result.inputCount, 2)
    assert.ok(result.feeSats > 0n)
    assert.ok(result.changeSats > 0n)
  })

  it('parseArgs requires an explicit chain link', function () {
    assert.throws(
      () => parseArgs(['--sats-per-mb', '2000']),
      /prev-txid|genesis/i
    )

    const args = parseArgs(['--sats-per-mb', '2000', '--genesis'])
    assert.equal(args.prevTxid, ZERO_TXID)
    assert.equal(args.satsPerMb, 2000)
    assert.equal(args.broadcast, false)
  })

  it('parseArgs rejects fee rates below 1 sat/byte', function () {
    assert.throws(
      () => parseArgs(['--sats-per-mb', '2000', '--genesis', '--fee-rate', '0.5']),
      /at least 1 sat\/byte/
    )
    assert.equal(
      parseArgs(['--sats-per-mb', '2000', '--genesis', '--fee-rate', '2']).feeRate,
      2
    )
  })

  it('accepts BCH mainnet only', function () {
    assert.equal(resolveNetwork('mainnet'), Network.MAINNET)
    assert.equal(resolveNetwork('MAINNET'), Network.MAINNET)
    assert.equal(resolveNetwork(), Network.MAINNET)
    assert.equal(networkForAddress(POOL_ADDRESS), Network.MAINNET)

    const provider = createProvider(networkForAddress(POOL_ADDRESS))
    assert.equal(provider.network, Network.MAINNET)

    for (const network of ['testnet', 'testnet4', 'chipnet', 'testnet5']) {
      assert.throws(
        () => resolveNetwork(network),
        /only announces on BCH mainnet/
      )
    }
  })

  it('refuses a bchtest: pool address: BCH mainnet only', async function () {
    const testnetPool = encodeCashAddress({
      payload: new Uint8Array(32).fill(1),
      prefix: 'bchtest',
      type: 'p2sh'
    }).address

    assert.throws(
      () => validatePoolDepositAddress(testnetPool),
      /only announces on BCH mainnet/
    )
    assert.throws(
      () => networkForAddress(testnetPool),
      /only announces on BCH mainnet/
    )
    await assert.rejects(
      runAnnouncement({
        argv: [
          '--config', join(root, 'config', 'missing-mainnet-only-test-config.json'),
          '--pool-address', testnetPool,
          '--sats-per-mb', '2000',
          '--valid-from-height', '1',
          '--genesis'
        ],
        env: {},
        providerFactory: () => { throw new Error('provider should not be constructed') },
        log: () => {},
        error: () => {}
      }),
      /only announces on BCH mainnet/
    )
  })

  it('requires a P2SH32 p-address for the pool deposit address', function () {
    const p2pkh = encodeCashAddress({
      payload: new Uint8Array(20),
      prefix: 'bitcoincash',
      type: 'p2pkh'
    }).address
    const p2sh20 = encodeCashAddress({
      payload: new Uint8Array(20),
      prefix: 'bitcoincash',
      type: 'p2sh'
    }).address
    const p2sh32 = encodeCashAddress({
      payload: new Uint8Array(32),
      prefix: 'bitcoincash',
      type: 'p2sh'
    }).address

    assert.throws(() => validatePoolDepositAddress(p2pkh), /P2SH32/)
    assert.throws(() => validatePoolDepositAddress(p2sh20), /P2SH32/)
    assert.doesNotThrow(() => validatePoolDepositAddress(p2sh32))
  })

  it('never prints a supplied controller WIF', async function () {
    const provider = makeMainnetProvider()
    const controller = makeMainnetOperator('wif-redaction')
    provider.addUtxo(controller.addr, randomUtxo({ satoshis: 100_000n }))
    const wif = encodePrivateKeyWif(controller.priv, 'mainnet')

    const stdout = []
    const stderr = []
    const result = await runAnnouncement({
      argv: [
        '--config', join(root, 'config', 'missing-wif-test-config.json'),
        '--pool-address', POOL_ADDRESS,
        '--sats-per-mb', '2000',
        '--valid-from-height', '1',
        '--genesis'
      ],
      env: { POOL_REGISTRY_CONTROLLER_WIF: wif },
      providerFactory: () => provider,
      log: (line) => stdout.push(String(line)),
      error: (line) => stderr.push(String(line))
    })

    const out = stdout.join('\n')
    const err = stderr.join('\n')

    assert.ok(out.includes('controllerAddress'))
    assert.equal(result.controllerAddress, controller.addr)
    assert.equal(out.includes(wif), false)
    assert.equal(err.includes(wif), false)
  })

  it('refuses --broadcast without the controller WIF env var, before any tx build', function () {
    const run = spawnSync(process.execPath, [
      'scripts/announce-registry.mjs',
      '--pool-address', POOL_ADDRESS,
      '--sats-per-mb', '2000',
      '--valid-from-height', '1',
      '--genesis',
      '--broadcast'
    ], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, POOL_REGISTRY_CONTROLLER_WIF: '' }
    })

    assert.notEqual(run.status, 0)
    assert.match(run.stderr, /POOL_REGISTRY_CONTROLLER_WIF/)
    assert.doesNotMatch(run.stdout, /"txid":\s*"/)
  })
})
