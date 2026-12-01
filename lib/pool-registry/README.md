# Pool registry library (`PSP1`)

Shared encode/decode and pricing helpers for the PSFFPP pool registry. This is
the production home of the frozen wire format described in
[`docs/infra-changes.md`](../../docs/infra-changes.md) §"Protocol: Pool registry
OP_RETURN (frozen)". The pin-service and the ops CLIs must import this module;
do not reimplement PSP1 decoding elsewhere.

## Wire layout

`vout[0]` scriptPubKey:

```text
OP_RETURN
OP_PUSHDATA 50535031          # "PSP1"
OP_PUSHDATA 01                # version = 1
OP_PUSHDATA <poolCashAddrUtf8>
OP_PUSHDATA <validFromHeightLE8>
OP_PUSHDATA <satsPerMbLE8>
OP_PUSHDATA <prevRegistryTxidBin32>
```

Detection prefix: `6a0450535031` (`OP_RETURN <push 4> PSP1`).

| Field | Bytes | Rule |
|-------|-------|------|
| `lokad` | 4 | ASCII `PSP1` |
| `version` | 1 | Must be `0x01` |
| `poolCashAddr` | variable | UTF-8 cashaddr **with** prefix, `bitcoincash:` or `bchtest:`; P2SH32 allowed |
| `validFromHeight` | 8 | uint64 little-endian, always 8 bytes |
| `satsPerMb` | 8 | uint64 little-endian, always 8 bytes |
| `prevRegistryTxid` | 32 | Raw bytes in Bitcoin internal order; API takes/returns displayed txid hex |

Genesis announcements use 32 zero bytes for `prevRegistryTxid`. The chain rule
is: each announcement's `prevRegistryTxid` must equal the previous accepted
announcement's txid (no forks, no gaps).

## API

```js
import {
  encodeAnnouncement,
  decodeAnnouncement,
  isPsP1,
  computeSatsPerMb,
  requiredSats
} from './lib/pool-registry/index.js'

const { scriptHex, outputs } = encodeAnnouncement({
  poolCashAddr: 'bitcoincash:pzypdf3wv89zy75mvjj4aetn63nq8sc3cufmnkzzjq',
  validFromHeight: 920000,
  satsPerMb: 2000,
  prevRegistryTxid: '0'.repeat(64)
})

const fields = decodeAnnouncement(scriptHex)
const rate = computeSatsPerMb({ usdPerMb: 0.01, bchUsd: 950 })
const needed = requiredSats({ fileSizeBytes: 100_000, satsPerMb: rate })
```

`decodeAnnouncement()` returns `null` for non-PSP1 outputs and throws an `Error`
with a stable `code` (`PSP1_UNKNOWN_VERSION`, `PSP1_BAD_LENGTH`,
`PSP1_BAD_ADDRESS`, `PSP1_BAD_HEIGHT`, `PSP1_BAD_SATS_PER_MB`) for malformed
PSP1 records.

`requiredSats()` is the single normative definition of the PS010 §3
required-amount rule:

```text
max( ceil(fileSizeBytes * satsPerMb / 1e6),   # metered charge
     ceil(satsPerMb / 10),                    # 100 KB minimum charge
     546 )                                    # BCH dust floor
```

The 100 KB minimum charge and BCH dust floor live in this helper, exported as
`MIN_CHARGE_BYTES` (100000) and `DUST_SATS` (546). The pin-service imports this
module, and clients and validators **must not** re-derive or add floors of their
own. `computeSatsPerMb()` is an ops convenience for deriving an integer epoch
rate; it deliberately does not interact with these floors.

## Parity / reference implementation

The reference implementation is `psf-multisig-approval` v3
`lib/ps009v2/psp1-codec.js` (not published to npm). This library is the
production home; the reference repo remains the spec-first implementation for
the council/PS009 v2 flow.

Any change to the wire layout must be made in **both** codecs and gated by the
shared fixture vectors in
[`test/fixtures/registry-opreturn.json`](../../test/fixtures/registry-opreturn.json).
The test suite asserts that this codec decodes those fixtures to the exact
documented fields, so an accidental format change fails loudly in both repos.
