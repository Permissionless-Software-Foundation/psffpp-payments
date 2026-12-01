/*
  PSP1 pool-registry announcement codec (PS010 section 4.1).

  Wire layout (frozen in docs/infra-changes.md):

    OP_RETURN
    OP_PUSHDATA 50535031          # "PSP1"
    OP_PUSHDATA 01                # version = 1
    OP_PUSHDATA <poolCashAddrUtf8>
    OP_PUSHDATA <validFromHeightLE8>
    OP_PUSHDATA <satsPerMbLE8>
    OP_PUSHDATA <prevRegistryTxidBin32>

  Field rules:
    - version must be 0x01.
    - poolCashAddr is UTF-8 cashaddr *with* network prefix. P2SH32 addresses are
      accepted; only the prefix/charset are validated here.
    - validFromHeight and satsPerMb are uint64 little-endian, always 8 bytes.
    - prevRegistryTxid is 32 raw bytes in Bitcoin internal byte order. This
      module's API uses the *displayed* txid hex (explorer form) and reverses
      on the way in/out.

  Reference implementation (not a dependency):
    psf-multisig-approval v3 lib/ps009v2/psp1-codec.js
*/

import { binToHex, decodeTransaction, hexToBin } from '@bitauth/libauth'

const PSP1_LOKAD = 'PSP1'
const PSP1_LOKAD_HEX = '50535031'
const PSP1_VERSION = 1
const PSP1_DETECTION_PREFIX = '6a0450535031'
const ZERO_TXID = '0'.repeat(64)

const OP_RETURN = 0x6a
const OP_PUSHDATA1 = 0x4c
const OP_PUSHDATA2 = 0x4d
const OP_PUSHDATA4 = 0x4e

const MAX_UINT64 = BigInt('18446744073709551615')
const B256 = BigInt(256)

/*
  bchtest: is accepted on decode only, for PS010 section 4.1 and reference-codec
  parity (the reference implementation and its fixtures use it). This project
  never announces or validates on testnet; our tooling is mainnet-only.
*/
const POOL_ADDR_PREFIXES = ['bitcoincash:', 'bchtest:']
const POOL_ADDR_PATTERN = /^(bitcoincash|bchtest):[a-z0-9]+$/

function psp1Error (code, message) {
  const err = new Error(message)
  err.code = code
  return err
}

function isHex (value) {
  return typeof value === 'string' && value.length % 2 === 0 && /^[0-9a-fA-F]*$/.test(value)
}

function encodePushData (data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
  const len = buf.length

  if (len < OP_PUSHDATA1) {
    return Buffer.concat([Buffer.from([len]), buf])
  }
  if (len <= 0xff) {
    return Buffer.concat([Buffer.from([OP_PUSHDATA1, len]), buf])
  }
  if (len <= 0xffff) {
    const header = Buffer.alloc(3)
    header[0] = OP_PUSHDATA2
    header.writeUInt16LE(len, 1)
    return Buffer.concat([header, buf])
  }

  const header = Buffer.alloc(5)
  header[0] = OP_PUSHDATA4
  header.writeUInt32LE(len, 1)
  return Buffer.concat([header, buf])
}

function scriptFromPushes (pushes) {
  return Buffer.concat(pushes.map(encodePushData)).toString('hex')
}

function opReturnScript (pushes) {
  return '6a' + scriptFromPushes(pushes)
}

function readScriptPushes (scriptHex) {
  if (!isHex(scriptHex)) {
    throw psp1Error('PSP1_BAD_LENGTH', 'script must be an even-length hex string')
  }

  const buf = Buffer.from(scriptHex, 'hex')
  const pushes = []
  let i = 0

  while (i < buf.length) {
    const opcode = buf[i]
    i += 1

    let len
    if (opcode < OP_PUSHDATA1) {
      len = opcode
    } else if (opcode === OP_PUSHDATA1) {
      if (i + 1 > buf.length) throw psp1Error('PSP1_BAD_LENGTH', 'truncated OP_PUSHDATA1 length')
      len = buf[i]
      i += 1
    } else if (opcode === OP_PUSHDATA2) {
      if (i + 2 > buf.length) throw psp1Error('PSP1_BAD_LENGTH', 'truncated OP_PUSHDATA2 length')
      len = buf.readUInt16LE(i)
      i += 2
    } else if (opcode === OP_PUSHDATA4) {
      if (i + 4 > buf.length) throw psp1Error('PSP1_BAD_LENGTH', 'truncated OP_PUSHDATA4 length')
      len = buf.readUInt32LE(i)
      i += 4
    } else {
      // Non-push opcodes are ignored rather than rejected. This mirrors the
      // reference codec's lenient push walk; it is intentional parity, not a
      // validation guarantee.
      pushes.push({ opcode })
      continue
    }

    if (i + len > buf.length) {
      throw psp1Error('PSP1_BAD_LENGTH', 'truncated script push data')
    }
    pushes.push({ opcode, data: buf.slice(i, i + len) })
    i += len
  }

  return pushes
}

function dataPushes (scriptHex) {
  return readScriptPushes(scriptHex)
    .filter((push) => push.data)
    .map((push) => push.data)
}

function asmToScriptHex (asm) {
  if (typeof asm !== 'string' || asm.trim().length === 0) {
    throw psp1Error('PSP1_BAD_LENGTH', 'ASM string is required')
  }

  const tokens = asm.trim().split(/\s+/)
  if (tokens[0] !== 'OP_RETURN') {
    throw psp1Error('PSP1_NOT_PSP1', 'only an OP_RETURN script can be decoded from ASM')
  }

  const pushes = []
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i]

    // Some ASM renderers print '<length> 0x<data>'; the length is redundant.
    if (/^[0-9]+$/.test(token) && tokens[i + 1] && tokens[i + 1].startsWith('0x')) continue

    if (token.startsWith('0x') && isHex(token.slice(2))) {
      pushes.push(Buffer.from(token.slice(2), 'hex'))
      continue
    }
    if (isHex(token)) {
      pushes.push(Buffer.from(token, 'hex'))
      continue
    }
    throw psp1Error('PSP1_BAD_LENGTH', `unsupported ASM token: ${token}`)
  }

  return opReturnScript(pushes)
}

// A serialized BCH transaction begins with a 4-byte version field (1 or 2 in
// practice), followed by a compact-size vin count. Decode it with libauth so
// an ordinary script that merely happens to start with those bytes is not
// misclassified.
function looksLikeRawTransaction (hex) {
  if (typeof hex !== 'string' || hex.length < 20) return false
  const version = hex.slice(0, 8)
  if (version !== '01000000' && version !== '02000000') return false
  try {
    const decoded = decodeTransaction(hexToBin(hex))
    return typeof decoded !== 'string' &&
      Array.isArray(decoded.inputs) &&
      Array.isArray(decoded.outputs)
  } catch (err) {
    return false
  }
}

function scriptHexFromTransactionHex (txHex) {
  if (!isHex(txHex)) {
    throw psp1Error('PSP1_BAD_LENGTH', 'transaction hex must be an even-length hex string')
  }

  let decoded
  try {
    decoded = decodeTransaction(hexToBin(txHex))
  } catch (err) {
    throw psp1Error('PSP1_BAD_TRANSACTION', `could not decode transaction: ${err.message}`)
  }
  if (typeof decoded === 'string') {
    throw psp1Error('PSP1_BAD_TRANSACTION', `could not decode transaction: ${decoded}`)
  }
  if (!Array.isArray(decoded.outputs) || !decoded.outputs[0]) {
    throw psp1Error('PSP1_BAD_TRANSACTION', 'transaction has no vout[0]')
  }

  return binToHex(decoded.outputs[0].lockingBytecode).toLowerCase()
}

function scriptHexFromDecodedTransaction (tx) {
  if (tx && Array.isArray(tx.vout) && tx.vout[0]) {
    const out = tx.vout[0]
    if (typeof out.script === 'string') return out.script.toLowerCase()
    if (typeof out.scriptPubKey === 'string') return out.scriptPubKey.toLowerCase()
    if (out.scriptPubKey && typeof out.scriptPubKey.hex === 'string') return out.scriptPubKey.hex.toLowerCase()
  }
  if (tx && Array.isArray(tx.outputs) && tx.outputs[0]) {
    const out = tx.outputs[0]
    if (out.lockingBytecode instanceof Uint8Array) return binToHex(out.lockingBytecode).toLowerCase()
    if (typeof out.script === 'string') return out.script.toLowerCase()
  }
  throw psp1Error('PSP1_BAD_TRANSACTION', 'decoded transaction has no recognizable vout[0]')
}

function toScriptHex (input) {
  if (typeof input !== 'string') {
    if (input && typeof input === 'object') {
      if (typeof input.txHex === 'string') return scriptHexFromTransactionHex(input.txHex)
      if (typeof input.tx === 'string') return scriptHexFromTransactionHex(input.tx)
      if (input.tx && typeof input.tx === 'object') return scriptHexFromDecodedTransaction(input.tx)
      if (Array.isArray(input.vout) && input.vout[0]) {
        const out = input.vout[0]
        if (typeof out.script === 'string') return out.script.toLowerCase()
        if (typeof out.scriptPubKey === 'string') return out.scriptPubKey.toLowerCase()
        if (out.scriptPubKey && typeof out.scriptPubKey.hex === 'string') return out.scriptPubKey.hex.toLowerCase()
      }
      if (Array.isArray(input.outputs) && input.outputs[0]) {
        const out = input.outputs[0]
        if (typeof out.script === 'string') return out.script.toLowerCase()
        if (out.lockingBytecode instanceof Uint8Array) return binToHex(out.lockingBytecode).toLowerCase()
      }
      if (typeof input.hex === 'string') return toScriptHex(input.hex)
    }
    throw psp1Error('PSP1_NOT_PSP1', 'script hex or ASM is required')
  }

  const str = input.trim()
  if (str.startsWith('OP_')) return asmToScriptHex(str)
  if (!isHex(str)) throw psp1Error('PSP1_BAD_LENGTH', 'script must be an even-length hex string')

  const hex = str.toLowerCase()
  if (looksLikeRawTransaction(hex)) {
    throw psp1Error(
      'PSP1_INPUT_LOOKS_LIKE_RAW_TX',
      'input looks like a serialized transaction; pass { txHex } / { tx } to extract vout[0], or pass the vout[0] script hex directly'
    )
  }
  return hex
}

function isOpReturn (scriptHex) {
  return typeof scriptHex === 'string' && scriptHex.slice(0, 2).toLowerCase() === OP_RETURN.toString(16)
}

function encodeUint64LE (value, fieldName, code) {
  let big
  if (typeof value === 'bigint') {
    big = value
  } else if (typeof value === 'number' || typeof value === 'string') {
    const str = String(value)
    if (!/^[0-9]+$/.test(str)) {
      throw psp1Error(code, `${fieldName} must be a non-negative integer`)
    }
    if (typeof value === 'number' && !Number.isSafeInteger(value)) {
      throw psp1Error(code, `${fieldName} must be a safe integer (or pass a decimal string / BigInt)`)
    }
    big = BigInt(str)
  } else {
    throw psp1Error(code, `${fieldName} must be a non-negative integer`)
  }

  if (big < 0n || big > MAX_UINT64) {
    throw psp1Error(code, `${fieldName} does not fit in a uint64`)
  }

  const buf = Buffer.alloc(8)
  for (let i = 0; i < 8; i++) {
    buf[i] = Number(big % B256)
    big /= B256
  }
  return buf
}

function decodeUint64LE (buf, fieldName = 'uint64') {
  if (!Buffer.isBuffer(buf) || buf.length !== 8) {
    throw psp1Error('PSP1_BAD_LENGTH', `${fieldName} must be exactly 8 bytes`)
  }
  let big = 0n
  for (let i = 7; i >= 0; i--) {
    big = big * B256 + BigInt(buf[i])
  }
  if (big <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(big)
  return big
}

function encodeTxidInternal (txidHex) {
  if (typeof txidHex !== 'string' || !/^[0-9a-fA-F]{64}$/.test(txidHex)) {
    throw psp1Error('PSP1_BAD_LENGTH', 'prevRegistryTxid must be a 64-character hex txid')
  }
  return Buffer.from(txidHex, 'hex').reverse()
}

function decodeTxidInternal (buf) {
  if (!Buffer.isBuffer(buf) || buf.length !== 32) {
    throw psp1Error('PSP1_BAD_LENGTH', 'prevRegistryTxid must be 32 bytes')
  }
  return Buffer.from(buf).reverse().toString('hex')
}

function validatePoolCashAddr (poolCashAddr) {
  if (typeof poolCashAddr !== 'string' || !POOL_ADDR_PATTERN.test(poolCashAddr)) {
    throw psp1Error(
      'PSP1_BAD_ADDRESS',
      `poolCashAddr must be a lowercase cashaddr with prefix ${POOL_ADDR_PREFIXES.join(' or ')}`
    )
  }
  return poolCashAddr
}

/*
  Encode a PSP1 announcement.

  Returns the decoded field set plus:
    - scriptHex: the complete vout[0] scriptPubKey
    - outputs: a shape ready for tx builders: [{ to: null, amount: 0n, script }]
*/
function encodeAnnouncement ({
  poolCashAddr,
  validFromHeight,
  satsPerMb,
  prevRegistryTxid = ZERO_TXID,
  version = PSP1_VERSION
} = {}) {
  validatePoolCashAddr(poolCashAddr)

  if (version !== PSP1_VERSION) {
    throw psp1Error('PSP1_UNKNOWN_VERSION', `Unsupported PSP1 version: ${version} (only ${PSP1_VERSION} is defined)`)
  }

  if (validFromHeight === undefined || validFromHeight === null) {
    throw psp1Error('PSP1_BAD_HEIGHT', 'validFromHeight is required')
  }
  if (satsPerMb === undefined || satsPerMb === null) {
    throw psp1Error('PSP1_BAD_SATS_PER_MB', 'satsPerMb is required')
  }

  const heightBuf = encodeUint64LE(validFromHeight, 'validFromHeight', 'PSP1_BAD_HEIGHT')
  const satsBuf = encodeUint64LE(satsPerMb, 'satsPerMb', 'PSP1_BAD_SATS_PER_MB')
  const prevBuf = encodeTxidInternal(prevRegistryTxid)

  const scriptHex = opReturnScript([
    Buffer.from(PSP1_LOKAD_HEX, 'hex'),
    Buffer.from([version]),
    Buffer.from(poolCashAddr, 'utf8'),
    heightBuf,
    satsBuf,
    prevBuf
  ])

  const height = decodeUint64LE(heightBuf)
  const sats = decodeUint64LE(satsBuf)

  return {
    lokad: PSP1_LOKAD,
    version,
    poolCashAddr,
    validFromHeight: height,
    satsPerMb: sats,
    prevRegistryTxid: prevRegistryTxid.toLowerCase(),
    scriptHex,
    outputs: [{ to: null, amount: 0n, script: scriptHex }]
  }
}

/*
  Cheap PSP1 detection, per PS010: script hex starts with 6a0450535031.
  Returns false for anything malformed or non-PSP1.
*/
function isPsP1 (input) {
  try {
    const scriptHex = toScriptHex(input)
    return scriptHex.startsWith(PSP1_DETECTION_PREFIX)
  } catch (err) {
    return false
  }
}

/*
  Decode a PSP1 announcement from a vout[0] scriptPubKey hex string, ASM string
  (e.g. 'OP_RETURN 50535031 ...'), or a transaction-like object.

  Returns null when the input is not a PSP1 output. Throws an Error with a
  stable err.code when the input *is* PSP1 but malformed.
*/
function decodeAnnouncement (input) {
  const scriptHex = toScriptHex(input)

  if (!isOpReturn(scriptHex)) return null

  let pushes
  try {
    pushes = dataPushes(scriptHex)
  } catch (err) {
    if (scriptHex.includes(PSP1_LOKAD_HEX)) throw err
    return null
  }

  if (pushes.length === 0) return null
  if (pushes[0].toString('hex') !== PSP1_LOKAD_HEX) return null

  if (pushes.length !== 6) {
    throw psp1Error(
      'PSP1_BAD_LENGTH',
      `PSP1 record must contain exactly 6 pushes (lokad, version, poolCashAddr, validFromHeight, satsPerMb, prevRegistryTxid); found ${pushes.length}`
    )
  }

  const [, versionBuf, addrBuf, heightBuf, satsBuf, prevTxidBuf] = pushes

  if (versionBuf.length !== 1) {
    throw psp1Error('PSP1_BAD_LENGTH', `PSP1 version push must be exactly 1 byte; found ${versionBuf.length}`)
  }
  if (versionBuf[0] !== PSP1_VERSION) {
    throw psp1Error('PSP1_UNKNOWN_VERSION', `Unknown PSP1 version: ${versionBuf[0]}`)
  }

  let poolCashAddr
  try {
    poolCashAddr = new TextDecoder('utf-8', { fatal: true }).decode(addrBuf)
  } catch (err) {
    throw psp1Error('PSP1_BAD_ADDRESS', `PSP1 poolCashAddr is not valid UTF-8: ${err.message}`)
  }
  validatePoolCashAddr(poolCashAddr)

  if (heightBuf.length !== 8) {
    throw psp1Error('PSP1_BAD_LENGTH', `PSP1 validFromHeight must be 8 bytes; found ${heightBuf.length}`)
  }
  if (satsBuf.length !== 8) {
    throw psp1Error('PSP1_BAD_LENGTH', `PSP1 satsPerMb must be 8 bytes; found ${satsBuf.length}`)
  }
  if (prevTxidBuf.length !== 32) {
    throw psp1Error('PSP1_BAD_LENGTH', `PSP1 prevRegistryTxid must be 32 bytes; found ${prevTxidBuf.length}`)
  }

  return {
    lokad: PSP1_LOKAD,
    version: versionBuf[0],
    poolCashAddr,
    validFromHeight: decodeUint64LE(heightBuf),
    satsPerMb: decodeUint64LE(satsBuf),
    prevRegistryTxid: decodeTxidInternal(prevTxidBuf),
    scriptHex
  }
}

export {
  PSP1_LOKAD,
  PSP1_LOKAD_HEX,
  PSP1_VERSION,
  PSP1_DETECTION_PREFIX,
  ZERO_TXID,
  encodeAnnouncement,
  decodeAnnouncement,
  isPsP1,
  // exported for tests / advanced callers
  encodeUint64LE,
  decodeUint64LE,
  encodeTxidInternal,
  decodeTxidInternal,
  opReturnScript
}

export default {
  encodeAnnouncement,
  decodeAnnouncement,
  isPsP1
}
