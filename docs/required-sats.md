# `requiredSats`: the PS010 formula and the normative dust bound

Our payment tooling is BCH mainnet-only; testnet and chipnet are not supported.

The normative definition is PS010 §3.2/§3.3, implemented once in
[`lib/pool-registry/pricing.js`](../lib/pool-registry/pricing.js):

```text
requiredSats({ fileSizeBytes, satsPerMb }) =
  max( ceil(fileSizeBytes * satsPerMb / 1e6),   # metered charge
       ceil(0.1 * satsPerMb),                   # 100 KB minimum charge
       546 )                                    # BCH network dust bound
```

The implementation uses exact integer/BigInt arithmetic (multiply before
dividing) so boundary cases are not rounded up an extra satoshi by floating
point.

| Input | Result |
|-------|--------|
| 0.1 MB (100,000 bytes) at 2000 sats/MB | `max(200, 200, 546)` = **546** |
| 90 KB (90,000 bytes) at 2000 sats/MB | `max(180, 200, 546)` = **546** |
| 1 byte at 2000 sats/MB | `max(1, 200, 546)` = **546** |
| 1 MB (1,000,000 bytes) at 2000 sats/MB | `max(2000, 200, 546)` = **2000** |

A zero rate still yields **0**: there is no charge to round up, so the dust
bound does not manufacture a price and callers stay free to reject a zero-rate
claim under their own policy.

## Dust bound (normative since PS010 amendment 2026-12-11)

The 546-sat BCH dust bound is now part of PS010 §3.3 (specifications PR #12,
merged 2026-12-11) and is applied **inside** `requiredSats()`. An output below
the network dust limit cannot be relayed, so the price can never fall below it.
`DUST_SATS` (`546n`) is exported for callers that need the constant.

Concretely: a 90 KB file at 2000 sats/MB now requires **546 sats** directly from
the shared function — `max(180, 200, 546) = 546`. Clients and validators MUST
NOT compute or add a floor of their own, and the pin-service MUST NOT re-derive
one from `fileSizeBytes`.
