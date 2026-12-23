# Pool registry library (`PSP1`)

Shared encode/decode and pricing helpers for the PSFFPP pool registry. This is
the production home of the frozen wire format described in
[`docs/infra-changes.md`](../../docs/infra-changes.md) §"Protocol: Pool registry
OP_RETURN (frozen)". The pin-service and the ops CLIs must import this module;
do not reimplement PSP1 decoding elsewhere. Our tooling is BCH mainnet-only:
`announce-registry` accepts only `bitcoincash:` P2SH32 pool addresses.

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

It accepts a `vout[0]` script hex string, an ASM string, a transaction-like
object with `vout[0]`, or an explicit `{ txHex }` / `{ tx }` transaction input
(whose `vout[0]` is extracted). A bare serialized-transaction hex string is
rejected with `PSP1_INPUT_LOOKS_LIKE_RAW_TX` rather than being mistaken for a
script and silently returning `null`.

`requiredSats()` is the normative PS010 §3.2/§3.3 rule:

```text
max( ceil(fileSizeBytes * satsPerMb / 1e6),   # metered charge
     4000 )                                    # flat minimum payment
```

The flat 4,000-sat minimum payment is part of this helper; `MIN_PAYMENT_SATS`
(`4000n`) is exported for callers that need the constant. Clients and
validators **must not** re-derive or add floors of their own (the pin-service
must not re-derive a floor from `fileSizeBytes`). `computeSatsPerMb()` is an
ops convenience for deriving an integer epoch rate; it deliberately does not
interact with these rules.

### Minimum payment (normative since PS010 amendment 2026-12-24)

The flat 4,000-sat minimum payment is part of PS010 §3.3 (amended 2026-12-24:
keep $0.01/MB, raise the floor to 4,000 sats) and is applied inside
`requiredSats()`. It replaces the old 100 KB minimum charge and subsumes the
546-sat BCH dust bound: a 90 KB file at 2000 sats/MB now requires 4,000 sats
straight from the shared function. `MIN_CHARGE_BYTES` (`100_000`) and
`DUST_SATS` (`546n`) remain exported for API compatibility only (legacy,
unused by `requiredSats()`). See
[`docs/required-sats.md`](../../docs/required-sats.md).

## Parity / reference implementation

The reference implementation is `psf-multisig-approval` v3
`lib/ps009v2/psp1-codec.js` (not published to npm). This library is the
production home; the reference repo remains the spec-first implementation for
the council/PS009 v2 flow.

The push-data walk intentionally ignores non-push opcodes instead of rejecting
them, matching the reference codec's lenient treatment. That is parity, not a
validation guarantee: PSP1 records are still required to be a pure OP_RETURN
push sequence, and malformed PSP1 pushes fail with a stable `PSP1_BAD_LENGTH`
code.

Any change to the wire layout must be made in **both** codecs and gated by the
shared fixture vectors in
[`test/fixtures/registry-opreturn.json`](../../test/fixtures/registry-opreturn.json).
The test suite asserts that this codec decodes those fixtures to the exact
documented fields, so an accidental format change fails loudly in both repos.
