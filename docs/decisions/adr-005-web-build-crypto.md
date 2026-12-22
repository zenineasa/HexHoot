---
type: Architecture Decision Record
title: "ADR-005: The web build uses the @noble libraries"
description: An exception to ADR-002 for the web version only. Browsers lack ML-KEM, ML-DSA and scrypt, so the web build runs Core's unchanged crypto code on @noble's audited JavaScript implementations, checked byte for byte against Electron's BoringSSL.
tags: [adr, cryptography, web]
status: draft
decision_status: Proposed
generated: { by: claude-code/claude-opus-5-5, at: 2026-12-22T15:00:00Z }
sources:
  - { id: adr002, resource: /decisions/adr-002-builtin-crypto-only.md, title: "ADR-002: Built-in Electron crypto only" }
  - { id: web, resource: /design/web-version.md, title: HexHoot on the web }
---

# Context

[ADR-002](/decisions/adr-002-builtin-crypto-only.md) allows no third-party runtime crypto: Core uses Node's `crypto` (BoringSSL) in Electron. The [web version](/design/web-version.md) runs the same Core in a browser, which has no Node `crypto`. WebCrypto has P-521, AES-GCM, HKDF and SHA-512, but not ML-KEM-1024, ML-DSA-87 or scrypt in every browser, and it is asynchronous where Core's code is not.

# Decision

- **For the web build only**, Core's `require('crypto')` is served by a small shim (`web/shims/crypto.mjs`) over the [@noble](https://paulmillr.com/noble/) libraries: `@noble/hashes` (SHA-512, HMAC, HKDF, scrypt), `@noble/curves` (P-521 ECDH and ECDSA), `@noble/ciphers` (AES-256-GCM) and `@noble/post-quantum` (ML-KEM-1024, ML-DSA-87). They are pure JavaScript, have no dependencies and have had public audits.
- **Core, the protocol and the wire format do not change.** The shim implements only the part of Node's API that Core uses.
- **The desktop app is unchanged** and still follows ADR-002. The @noble packages are development dependencies, bundled into the web build only; the packaged app does not contain them.
- **Compatibility is tested**, not assumed. `test/web/compat.test.mjs` runs the web bundle next to Electron's crypto: the same name and password give the same address and keys, signatures verify both ways, a desktop and a web Messenger chat, and backups open on either side. ML-DSA and ML-KEM key generation from seeds, P-521 signatures (IEEE P1363) and ECDH shared secrets match BoringSSL byte for byte.

# Consequences

- **Benefits:** one protocol implementation for both clients; web and desktop users are one network.
- **Costs:** a second crypto implementation in the trust chain, which the [external review](/plan/external-review.md) must cover. JavaScript gives weaker guarantees against timing side channels than BoringSSL. scrypt at N=2²⁰ takes about 3 s (2.5 s native) and needs 1 GiB, which some phones may not have.
- **Accepted trade-off:** the web version is already the less trusted client, because the site can serve changed code ([web version](/design/web-version.md)). The crypto library is not its weakest point.
