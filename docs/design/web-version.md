---
type: Design
title: HexHoot on the web
description: The same HexHoot as a static web app with no server of our own. Browsers talk over a WebRTC carrier, found through public WebTorrent trackers; the desktop app adds that carrier so both are one network.
tags: [design, web, webrtc, carriers]
status: draft
generated: { by: claude-code/claude-opus-5-5, at: 2026-12-22T12:00:00Z }
---

**W1 is implemented** (2026-12-22): `modules/WebRtc` (the host, its hidden window and preload) and `modules/Protocol/WebRtcCarrier.js`, off by default. Tested in `test/protocol/webrtc.test.js` (the real host and a real local tracker, with an in-memory `RTCPeerConnection`) and in `test/e2e/chat.e2e.mjs` (two Electron apps, Chromium's WebRTC, 100 messages), on macOS and in the Ubuntu CI container.

**W3 and W4 are implemented** (2026-12-22), not yet deployed. `node scripts/build-web.mjs` writes a static site to `out/web`: the unchanged UI, `web/bridge.mjs` (the page's `window.hexhoot`, and the WebRTC host) and `web/core-worker.mjs` (the unchanged Core in a module worker, bundled by esbuild with the shims in `web/shims`). Crypto follows [ADR-005](/decisions/adr-005-web-build-crypto.md) (Proposed). Tested by `test/web/compat.test.mjs` (the web bundle against Electron's crypto) and `test/e2e/web.e2e.mjs`, which opens the site in Chromium, Firefox and WebKit through Playwright: a web user and a desktop user befriend and chat, the browser closes and comes back signed in to what was sent meanwhile, and two web users chat. W2 is not done: WebRTC is still off in the desktop app, so a web user can reach desktop users only in tests.

# Goal

The same HexHoot in a web browser: the same address, account, handshake, ratchet and messages, talking to desktop users. It is a static site (GitHub Pages is enough), and **the project runs no server**: no relay, no signalling server, no Node.js process anywhere.

# What a browser cannot do

A web page cannot open UDP or TCP sockets or accept incoming connections. This is the browser's sandbox, so it applies to JavaScript, to WASM, and to a whole Linux running in an emulator (v86, WebVM), whose network card is itself a WebSocket to someone's relay. Therefore:

- **Hyperswarm cannot run in a browser.** HyperDHT needs UDP and hole-punching. A WASM build of it would compile but could not reach the network.
- **The LAN carrier cannot either.**
- What a page *can* use is WebSocket, HTTP and **WebRTC**. WebRTC is the only way two browsers connect directly, with NAT traversal, but each connection needs its offer and answer passed between the two sides first (signalling).

WebTorrent works the same way: browser peers speak WebRTC, find each other through public WebSocket trackers, and desktop clients that speak both protocols connect them to classic BitTorrent.

# Design

## One network, three carriers

The Messenger already sends through any number of carriers ([wire protocol](/design/wire-protocol-v2.md)). The web version adds a third, and everything above the carriers stays the same.

| | WebRTC | Hyperswarm (DHT) | LAN |
|---|---|---|---|
| **Browser** | yes | no | no |
| **Desktop** | yes (new) | yes | yes |

- Browser to browser, and browser to desktop: WebRTC.
- Desktop to desktop: whichever carrier works, as today. WebRTC may help where the DHT struggles.
- A desktop app older than the WebRTC carrier cannot reach web users.

## Signalling through public WebTorrent trackers

No server of ours passes the offers. Public WebTorrent trackers already pass WebRTC offers and answers between peers who share a 20-byte `info_hash`, over WebSocket, and several are run by volunteers. We use their protocol unchanged:

- **The meeting point** is `info_hash = SHA-512(parts("hexhoot/v2/webrtc", topic))[0..20]`, where `topic` is the DHT topic (a hash of the fingerprint, T1). It is unlinkable to the DHT topic without knowing it, and the tracker never sees an address or key.
- **The owner** of a topic announces on its `info_hash`, with no offers, and keeps announcing. It answers offers there.
- **A seeker** (someone writing to that person) announces on the same `info_hash` with a few offers. **Only the owner answers**; seekers ignore offers on a topic that is not theirs, so two people writing to the same person never connect to each other.
- The data channel opens, and HexHoot's handshake authenticates both sides. A tracker that passes offers to the wrong peer causes a failed handshake, nothing more.
- Several trackers are used at once, so one going down does not matter. The list is configurable.

ICE uses public STUN servers (Google's and Cloudflare's), which tell a browser its public address and see only that. There is **no TURN** (it would be a relay server), so a pair of very strict networks (symmetric NAT, some mobile and corporate networks) may fail to connect. Desktop bridging (below) is the later answer for that.

## The data channel

One ordered, reliable data channel per connection. It carries the same `u32be length ‖ envelope` frames as Hyperswarm, cut into chunks of at most 64 KiB, because browsers limit a data channel message to 256 KiB and a frame can be 1 MiB. The receiver puts the bytes back through the same `FrameDecoder`.

## In the desktop app

Neither Electron's main process nor Core's `utilityProcess` has WebRTC; only a renderer does. So:

- A **hidden, sandboxed window** (the *WebRTC host*, `modules/WebRtc`) runs the signalling and the `RTCPeerConnection`s. It uses Chromium's own WebRTC, the same stack as the browsers it talks to, and adds no runtime dependency (in the spirit of [ADR-002](/decisions/adr-002-builtin-crypto-only.md)).
- The host only moves bytes. Core's `WebRtcCarrier` (`modules/Protocol`) does the framing and routing, like `DhtCarrier`, and talks to the host over a `MessagePort` that the main process sets up.
- The host has no access to Core, keys or messages: it sees `info_hash`es and ciphertext.
- In the web version, the same host code runs in the page itself.

## Privacy

| Who | Sees |
|---|---|
| A tracker | IP addresses, and which `info_hash`es each one announces on or seeks. Someone who knows your address can check whether you are online, as with the DHT topic today (T1, [Q9](/plan/open-questions.md)). |
| STUN | Your IP address. |
| Each other (the two peers) | Each other's IP addresses, as with Hyperswarm. |
| Nobody in between | Message content: the data channel carries HexHoot's end-to-end encrypted envelopes, inside WebRTC's own DTLS. |

Offers contain ICE candidates. Chromium hides local addresses behind mDNS names, but the public address is visible to the tracker. Encrypting offers to the topic owner is possible later.

## Security of the web version itself

A web page is downloaded again on every visit, so **whoever controls the site can serve changed code to one person** and read their messages. The desktop app is installed once from a signed build. The web version must be presented as the less trusted client in the README and [SECURITY.md](../../SECURITY.md). Possible mitigations, none complete: publishing hashes of each release, a service worker that refuses unannounced updates, or Chrome's signed Isolated Web Apps.

## What else changes in the browser

| | Desktop | Browser |
|---|---|---|
| ECDH/ECDSA P-521, AES-256-GCM, HKDF, SHA-512 | Node `crypto` | @noble, behind a `node:crypto` shim ([ADR-005](/decisions/adr-005-web-build-crypto.md)). WebCrypto is asynchronous and Core's code is not. |
| ML-KEM-1024, ML-DSA-87 | Node `crypto` (BoringSSL) | `@noble/post-quantum`, byte-compatible with BoringSSL. Must be in the external review. |
| scrypt (N=2²⁰) | Node `crypto` | `@noble/hashes`, about 3 s and 1 GiB of memory |
| Storage | `node:sqlite` | sqlite-wasm with its OPFS "SAH pool": synchronous and durable, and needs no cross-origin isolation headers, which GitHub Pages cannot send. One tab at a time; a second tab says so. The keyring file lives in the same pool. |
| Staying signed in | OS keychain (`safeStorage`) | A non-extractable AES-GCM key in IndexedDB. Script on the page can use it but not read it out; anyone with the browser profile can sign in, as with a keychain that unlocks at login. |
| Core | `utilityProcess` | A module worker; the WebRTC host stays in the page, because workers have no `RTCPeerConnection` |
| Receiving | While the app runs | Only while the tab is open |

## Engines

The E2E test runs in all three engines, peers on one computer. Each hides local addresses behind `.local` names by default; tests use a local STUN server (`test/peers/stun.js`), so each also offers its address the way it would with a public STUN server. WebKit offers only `.local` names without one. Playwright's WebKit on macOS shares OPFS between profiles, so each web peer in a test has its own origin; its Windows build has no WebRTC and is skipped there. Safari's private browsing has no OPFS, and the app says it cannot start. On a phone, two peers on different mobile networks may still fail to connect without TURN (W5).

# Phases

| Phase | What | Done when |
|---|---|---|
| **W1** | `WebRtcCarrier` and the WebRTC host in the desktop app, off by default (`HEXHOOT_TRANSPORTS=webrtc` in tests). A local WebTorrent tracker for tests. | Unit tests for the carrier and the signalling; the E2E chat test passes over WebRTC alone. |
| **W2** | Turn it on for everyone, after a trial on real networks through the public trackers. | Two desktop apps on different networks chat over WebRTC alone; the default and the tracker list are decided ([Q17](/plan/open-questions.md)). |
| **W3** | Core in the browser: crypto, storage and keyring behind small interfaces, with a browser implementation of each. | The protocol and Core tests pass in a browser. ADR-002's web exception is accepted. |
| **W4** | The web app: the same UI on GitHub Pages, talking to the browser Core. | A browser and a desktop app befriend and chat. |
| **W5** (optional) | Desktop bridging: a desktop app passes ciphertext between a web user and the DHT, for networks where WebRTC cannot connect. | |
