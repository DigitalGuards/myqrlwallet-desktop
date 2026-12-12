# Signing fixtures

`canonical.json` is an unchanged copy of the shared web wallet and Connect SDK
fixture. The copies at frontend revision `103f6ad345796acab69673b04a3fac6fb36d0071`
and SDK revision `9d74a48bb219b7bb03749fb848e2b28ee86b3021` are byte-identical.

`schemeVectors` covers current v1/v2 encoding; `schemeSigningVectors` locks
deterministic ML-DSA-87 outputs using public test seeds. Historical `typedVectors`
contain legacy addresses and exercise rejection. Fixture generation belongs to
the shared wallet/SDK protocol tests.

`signer-tx-vectors.json` pins the bytes of the signer's transaction path. Its
raw transactions and hashes came from `signTransaction` in
`src/signer/signing.ts` under `@theqrl/web3` 6.0.0 for chain 3151910, the test
network with Keccak-512 hashes (desktop 1.4.13; `recordedWith` lists the
packages). They replaced the `@theqrl/web3` 1.0.3 recordings of desktop 1.4.8
on 8 Dec 2026 because 6.0.0 signs the Keccak-512 digest and returns a 64-byte
hash: with the old chain id every field stayed byte-identical and the bytes
differed from the first signature byte on, and the new network's node checked
four of the new signatures (refused for funds only). The seed is the public test seed
of `schemeSigningVectors`. ML-DSA-87 signing is hedged with one 32-byte draw
from `crypto.getRandomValues`; `test/signer.txVectors.test.ts` answers that
draw with each vector's `rnd` bytes, so a web3 build that encodes and signs
the same way reproduces every vector exactly. Keep the recorded values when a
vector fails: the failure means the signed bytes changed.

Desktop 1.4.14 moved to the QRL v2.0 RC1 Testnet (chain 32382) with the same
`@theqrl/web3` 6.0.0 and node software, so the vectors stay as recorded for
chain 3151910: the chain id is an input of `signTransaction`, and the vectors
pin how the signer encodes and signs. On 12 Dec 2026 the RC1 node checked the
first vector signed again for chain 32382 (refused for funds only) and refused
the same transaction signed for chain 3151910 with "invalid chain id for
signer".
