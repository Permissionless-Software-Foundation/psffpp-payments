# `requiredSats`: the PS010 formula and the 4,000-sat minimum payment

Our payment tooling is BCH mainnet-only; testnet and chipnet are not supported.

The normative definition is PS010 §3.2/§3.3, implemented once in
[`lib/pool-registry/pricing.js`](../lib/pool-registry/pricing.js):

```text
requiredSats({ fileSizeBytes, satsPerMb }) =
  max( ceil(fileSizeBytes * satsPerMb / 1e6),   # metered charge
       4000 )                                    # flat minimum payment
```

`satsPerMb` stays at the metered rate (5,700 sats/MB at $0.01/MB); the rate
itself is unchanged. The implementation uses exact integer/BigInt arithmetic
(multiply before dividing) so boundary cases are not rounded up an extra
satoshi by floating point.

| Input | Result |
|-------|--------|
| 0.1 MB (100,000 bytes) at 2000 sats/MB | `max(200, 4000)` = **4000** |
| 90 KB (90,000 bytes) at 2000 sats/MB | `max(180, 4000)` = **4000** |
| 1 byte at 2000 sats/MB | `max(1, 4000)` = **4000** |
| 0 bytes at 2000 sats/MB | `max(0, 4000)` = **4000** |
| 100 KB at 5700 sats/MB | `max(570, 4000)` = **4000** |
| 1 MB (1,000,000 bytes) at 5700 sats/MB | `max(5700, 4000)` = **5700** |
| 2 MB (2,000,000 bytes) at 5700 sats/MB | `max(11400, 4000)` = **11400** |
| 100 KB at 10,000 sats/MB | `max(1000, 4000)` = **4000** |

A zero rate still yields **0**: there is no charge to round up, so the minimum
payment does not manufacture a price and callers stay free to reject a
zero-rate claim under their own policy.

## Minimum payment (normative since PS010 amendment 2026-12-24)

The flat **4,000-sat minimum payment** is part of PS010 §3.3 (amended
2026-12-24: "raise the floor to 4,000 sats. So keep the cost at $0.01/MB, but
the minimum payment is 4,000 sats.") and is applied **inside** `requiredSats()`.
It replaces the previous 100 KB minimum charge (`ceil(satsPerMb / 10)`) and
subsumes the 546-sat BCH dust bound.

`MIN_PAYMENT_SATS` (`4000n`) is exported for callers that need the constant.
`MIN_CHARGE_BYTES` (`100_000`) and `DUST_SATS` (`546n`) are kept exported only
for API compatibility; both are legacy and no longer affect `requiredSats()`.

Validation acceptance (PS010 §7) is
`satsPaid >= max(floor(required * 0.98), 4000)`: the 98% tolerance never lets a
payment fall below the 4,000-sat floor. Concretely, `required = 4000` demands
exactly 4,000 sats, and `required = 10,000` accepts as little as 9,800 sats.
Clients and validators MUST NOT compute or add a floor of their own, and the
pin-service MUST NOT re-derive one from `fileSizeBytes`.
