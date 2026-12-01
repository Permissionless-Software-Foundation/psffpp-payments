import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  TransactionBuilder,
  randomUtxo
} from 'cashscript'
import {
  binToHex,
  decodeTransaction,
  hexToBin,
  publicKeyToP2pkhLockingBytecode
} from '@bitauth/libauth'
import {
  decodeAnnouncement
} from '../lib/pool-registry/psp1-codec.js'
import {
  buildAnnouncementTransaction,
  parseArgs
} from '../scripts/announce-registry.mjs'
import {
  makeOperator,
  makeProvider
} from './helpers.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const POOL_ADDRESS = 'bchtest:pzypdf3wv89zy75mvjj4aetn63nq8sc3cufmnkzzjq'
const ZERO_TXID = '0'.repeat(64)

describe('announce-registry (mock network)', function () {
  it('builds vout[0] = PSP1 OP_RETURN and vout[1] = controller change', async function () {
    const provider = makeProvider()
    const controller = makeOperator('controller')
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
    assert.equal(result.txid, result.txid.toLowerCase())
  })

  it('selects more than one UTXO when a single coin cannot cover fee + change', async function () {
    const provider = makeProvider()
    const controller = makeOperator('controller-small-coins')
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
