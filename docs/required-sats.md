# `requiredSats`: the PS010 formula and the pin-service dust guard

Our payment tooling is BCH mainnet-only; testnet and chipnet are not supported.

The normative definition is PS010 §3.2/§3.3, implemented once in
[`lib/pool-registry/pricing.js`](../lib/pool-registry/pricing.js):

```text
requiredSats({ fileSizeBytes, satsPerMb }) =
  max( ceil(fileSizeBytes / 1e6 * satsPerMb),   # metered charge
       ceil(0.1 * satsPerMb) )                  # 100 KB minimum charge
```

The implementation uses exact integer/BigInt arithmetic (multiply before
dividing) so boundary cases are not rounded up an extra satoshi by floating
point.

| Input | Result |
|-------|--------|
| 0.1 MB (100,000 bytes) at 2000 sats/MB | `max(200, 200)` = **200** |
| 90 KB (90,000 bytes) at 2000 sats/MB | `max(180, 200)` = **200** |
| 1 byte at 2000 sats/MB | `max(1, 200)` = **200** |
| 1 MB (1,000,000 bytes) at 2000 sats/MB | `max(2000, 200)` = **2000** |

## Implementation note (not normative)

The pin-service additionally refuses a claim whose required amount would be
below the BCH dust limit (**546 sats**), because such an output cannot be
relayed to the pool. That bound is an implementation guard, **NOT part of
PS010 §3.2**, and would need a PS010 amendment to become normative.

Concretely: a 90 KB file at 2000 sats/MB needs **200 sats** under the spec
formula, but the pin-service will demand **546 sats**. `requiredSats()` itself
does not apply the 546-sat bound; callers that also enforce the network dust
rule must do so explicitly.
