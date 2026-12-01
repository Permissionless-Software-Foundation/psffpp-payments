import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ZERO_TXID,
  decodeAnnouncement,
  encodeAnnouncement,
  isPsP1,
  opReturnScript
} from '../lib/pool-registry/psp1-codec.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const fixtures = JSON.parse(
  readFileSync(join(root, 'test', 'fixtures', 'registry-opreturn.json'), 'utf8')
)

const genesis = fixtures.vectors.find((vector) => vector.name === 'genesis')
const chained = fixtures.vectors.find((vector) => vector.name === 'chained')

describe('PSP1 registry codec', function () {
  it('decodes the frozen genesis fixture to the documented fields', function () {
    const decoded = decodeAnnouncement(genesis.scriptHex)

    assert.deepEqual(
      {
        lokad: decoded.lokad,
        version: decoded.version,
        poolCashAddr: decoded.poolCashAddr,
        validFromHeight: decoded.validFromHeight,
        satsPerMb: decoded.satsPerMb,
        prevRegistryTxid: decoded.prevRegistryTxid
      },
      genesis.expected
    )
    assert.equal(decoded.scriptHex, genesis.scriptHex)
  })

  it('decodes the chained fixture and preserves displayed txid byte order', function () {
    const decoded = decodeAnnouncement(chained.scriptHex)

    assert.deepEqual(
      {
        lokad: decoded.lokad,
        version: decoded.version,
        poolCashAddr: decoded.poolCashAddr,
        validFromHeight: decoded.validFromHeight,
        satsPerMb: decoded.satsPerMb,
        prevRegistryTxid: decoded.prevRegistryTxid
      },
      chained.expected
    )
  })

  it('re-encodes both fixtures byte-for-byte', function () {
    for (const vector of [genesis, chained]) {
      const encoded = encodeAnnouncement({
        poolCashAddr: vector.expected.poolCashAddr,
        validFromHeight: vector.expected.validFromHeight,
        satsPerMb: vector.expected.satsPerMb,
        prevRegistryTxid: vector.expected.prevRegistryTxid
      })
      assert.equal(encoded.scriptHex, vector.scriptHex)
      assert.equal(encoded.outputs.length, 1)
      assert.equal(encoded.outputs[0].amount, 0n)
      assert.equal(encoded.outputs[0].script, vector.scriptHex)
      assert.deepEqual(encoded.outputs[0].to, null)
    }
  })

  it('round-trips a non-genesis txid through internal byte order', function () {
    const txid = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
    const encoded = encodeAnnouncement({
      poolCashAddr: 'bitcoincash:pzypdf3wv89zy75mvjj4aetn63nq8sc3cufmnkzzjq',
      validFromHeight: 123456,
      satsPerMb: 5084,
      prevRegistryTxid: txid
    })

    // On the wire the txid is reversed relative to the displayed/explorer form.
    assert.equal(
      encoded.scriptHex.slice(-64),
      Buffer.from(txid, 'hex').reverse().toString('hex')
    )

    const decoded = decodeAnnouncement(encoded.scriptHex)
    assert.equal(decoded.prevRegistryTxid, txid)
    assert.equal(decoded.validFromHeight, 123456)
    assert.equal(decoded.satsPerMb, 5084)
  })

  it('detects only the frozen PSP1 OP_RETURN prefix', function () {
    assert.equal(isPsP1(genesis.scriptHex), true)
    assert.equal(isPsP1(chained.scriptHex), true)
    assert.equal(isPsP1('6a0400510000'), false)
    assert.equal(isPsP1('76a914' + '00'.repeat(20) + '88ac'), false)
    assert.equal(isPsP1('OP_RETURN 50535031 01'), true)
    assert.equal(isPsP1('not hex'), false)
  })

  it('returns null for non-PSP1 outputs', function () {
    assert.equal(decodeAnnouncement('6a0400510000'), null)
    assert.equal(decodeAnnouncement('76a914' + '00'.repeat(20) + '88ac'), null)
    assert.equal(decodeAnnouncement('6a'), null)
  })

  it('decodes an ASM string with bare hex pushes', function () {
    const asm = 'OP_RETURN 50535031 01 ' +
      Buffer.from(genesis.expected.poolCashAddr, 'utf8').toString('hex') +
      ' c0090e0000000000 d007000000000000 ' +
      '00'.repeat(32)
    const decoded = decodeAnnouncement(asm)

    assert.equal(decoded.poolCashAddr, genesis.expected.poolCashAddr)
    assert.equal(decoded.validFromHeight, genesis.expected.validFromHeight)
    assert.equal(decoded.satsPerMb, genesis.expected.satsPerMb)
    assert.equal(decoded.prevRegistryTxid, ZERO_TXID)
  })

  it('rejects unknown PSP1 versions', function () {
    const version2 = genesis.scriptHex.replace('505350310101', '505350310102')
    assert.throws(
      () => decodeAnnouncement(version2),
      (err) => err.code === 'PSP1_UNKNOWN_VERSION'
    )
    assert.throws(
      () => encodeAnnouncement({
        poolCashAddr: genesis.expected.poolCashAddr,
        validFromHeight: 1,
        satsPerMb: 1,
        version: 2
      }),
      (err) => err.code === 'PSP1_UNKNOWN_VERSION'
    )
  })

  it('rejects non-8-byte uint64 fields', function () {
    const badHeight = opReturnScript([
      Buffer.from('50535031', 'hex'),
      Buffer.from([1]),
      Buffer.from(genesis.expected.poolCashAddr, 'utf8'),
      Buffer.from('c0090e00', 'hex'), // only 4 bytes
      Buffer.from('d007000000000000', 'hex'),
      Buffer.alloc(32)
    ])
    assert.throws(
      () => decodeAnnouncement(badHeight),
      (err) => err.code === 'PSP1_BAD_LENGTH' && /validFromHeight/.test(err.message)
    )

    const badSats = opReturnScript([
      Buffer.from('50535031', 'hex'),
      Buffer.from([1]),
      Buffer.from(genesis.expected.poolCashAddr, 'utf8'),
      Buffer.from('c0090e0000000000', 'hex'),
      Buffer.from('d0070000', 'hex'), // only 4 bytes
      Buffer.alloc(32)
    ])
    assert.throws(
      () => decodeAnnouncement(badSats),
      (err) => err.code === 'PSP1_BAD_LENGTH' && /satsPerMb/.test(err.message)
    )
  })

  it('rejects truncated pushes instead of silently truncating', function () {
    assert.throws(
      () => decodeAnnouncement(genesis.scriptHex.slice(0, 200)),
      (err) => err.code === 'PSP1_BAD_LENGTH'
    )
  })

  it('rejects addresses without a supported cashaddr prefix', function () {
    assert.throws(
      () => encodeAnnouncement({
        poolCashAddr: 'pzypdf3wv89zy75mvjj4aetn63nq8sc3cufmnkzzjq',
        validFromHeight: 1,
        satsPerMb: 1
      }),
      (err) => err.code === 'PSP1_BAD_ADDRESS'
    )
    assert.throws(
      () => encodeAnnouncement({
        poolCashAddr: 'simpleledger:pzypdf3wv89zy75mvjj4aetn63nq8sc3cufmnkzzjq',
        validFromHeight: 1,
        satsPerMb: 1
      }),
      (err) => err.code === 'PSP1_BAD_ADDRESS'
    )
  })

  it('rejects invalid height and satsPerMb inputs', function () {
    const base = {
      poolCashAddr: genesis.expected.poolCashAddr,
      validFromHeight: 1,
      satsPerMb: 1
    }
    for (const badHeight of [-1, 1.5, 'abc', 2n ** 64n]) {
      assert.throws(
        () => encodeAnnouncement({ ...base, validFromHeight: badHeight }),
        (err) => err.code === 'PSP1_BAD_HEIGHT'
      )
    }
    for (const badSats of [-1, 1.5, 'abc', 2n ** 64n]) {
      assert.throws(
        () => encodeAnnouncement({ ...base, satsPerMb: badSats }),
        (err) => err.code === 'PSP1_BAD_SATS_PER_MB'
      )
    }
  })
})
