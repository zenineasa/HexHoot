/* Copyright (c) 2026 Zenin Easa Panthakkalakath */

// L2 tests for the WebRTC carrier (docs/design/web-version.md): Messengers
// over WebRtcCarrier, the real WebRTC host (modules/WebRtc/host.mjs) and a
// real local tracker (test/peers/tracker.js) over WebSocket. Node has no
// RTCPeerConnection, so a small in-memory one stands in for it here; the
// real one is tested end to end in Electron (test/e2e/chat.e2e.mjs).

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {EventEmitter} = require('node:events');
const {Messenger} = require('../../modules/Protocol/Messenger');
const WebRtcCarrier = require('../../modules/Protocol/WebRtcCarrier');
const {startTracker} = require('../peers/tracker');
const {randomIdentity} = require('../crypto/helpers');

/**
 * @param {function} check returns truthy when done
 * @param {string} what for the error
 * @param {number} [timeout] ms
 */
async function waitFor(check, what, timeout = 30000) {
    const end = Date.now() + timeout;
    while (!await check()) {
        if (Date.now() > end) {
            throw new Error('Timed out waiting for ' + what);
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
}

// ---- An in-memory RTCPeerConnection ----------------------------------------

const offerers = new Map(); // token in the offer's SDP -> offering pc

/** One end of a data channel */
class FakeChannel {
    constructor() {
        this.readyState = 'connecting';
        this.peer = null;
    }

    /** @param {Uint8Array} data delivered to the other end, later */
    send(data) {
        const bytes = data.buffer.slice(data.byteOffset,
            data.byteOffset + data.byteLength);
        setImmediate(() => this.peer?.readyState === 'open' &&
            this.peer.onmessage?.({data: bytes}));
    }

    /** Close both ends */
    close() {
        for (const end of [this, this.peer]) {
            if (end && end.readyState !== 'closed') {
                end.readyState = 'closed';
                setImmediate(() => end.onclose?.());
            }
        }
    }
}

/** Enough of RTCPeerConnection for the host */
class FakePeerConnection extends EventTarget {
    constructor() {
        super();
        this.iceGatheringState = 'complete';
        this.connectionState = 'new';
        this.channel = null;
    }

    createDataChannel() {
        this.channel = new FakeChannel();
        return this.channel;
    }

    async createOffer() {
        const token = crypto.randomUUID();
        offerers.set(token, this);
        return {type: 'offer', sdp: 'fake-offer ' + token};
    }

    async createAnswer() {
        return {type: 'answer', sdp: 'fake-answer ' + this.token};
    }

    async setLocalDescription(description) {
        this.localDescription = description;
    }

    async setRemoteDescription(description) {
        const token = description.sdp.split(' ')[1];
        if (description.type === 'offer') {
            this.token = token;
            return;
        }
        // An answer: connect the offerer (this) to whoever answered
        const answerer = [...answerers].find((pc) => pc.token === token);
        if (!answerer || offerers.get(token) !== this) {
            throw new Error('Unknown answer');
        }
        const theirs = new FakeChannel();
        theirs.peer = this.channel;
        this.channel.peer = theirs;
        setImmediate(() => {
            for (const pc of [this, answerer]) {
                pc.connectionState = 'connected';
            }
            this.channel.readyState = 'open';
            theirs.readyState = 'open';
            answerer.ondatachannel?.({channel: theirs});
            this.channel.onopen?.();
        });
    }

    close() {
        this.connectionState = 'closed';
        this.channel?.close();
        this.dispatchEvent(new Event('connectionstatechange'));
    }
}

// Peer connections that answered an offer, found by the offer's token
const answerers = new Set();
/** A FakePeerConnection that remembers it may answer */
class Answerable extends FakePeerConnection {
    constructor(...args) {
        super(...args);
        answerers.add(this);
    }
}

/**
 * A browser whose ICE gathering never completes, so each offer waits the
 * host's whole gathering time (WebKit on the macOS CI runners)
 */
class SlowGathering extends Answerable {
    constructor(...args) {
        super(...args);
        this.iceGatheringState = 'gathering';
    }
}

// ---- Wiring ----------------------------------------------------------------

/**
 * A WebRTC host behind a fake MessagePortMain, as Core sees it
 * @param {function} [RTCPeerConnection] the fake to use
 * @return {Promise<Object>} {port, host}
 */
async function hostPort(RTCPeerConnection = Answerable) {
    const {WebRtcHost} = await import('../../modules/WebRtc/host.mjs');
    const port = new EventEmitter();
    const host = new WebRtcHost({
        RTCPeerConnection,
        emit: (msg) => setImmediate(() => port.emit('message',
            {data: structuredClone(msg)})),
    });
    port.postMessage = (msg) => setImmediate(() =>
        host.handle(structuredClone(msg)));
    return {port, host};
}

/**
 * A Messenger over the WebRTC carrier
 * @param {Object} tracker from startTracker()
 * @param {function} [RTCPeerConnection] the fake to use
 * @return {Promise<Object>} {messenger, carrier, host, received, address}
 */
async function peer(tracker, RTCPeerConnection) {
    const {port, host} = await hostPort(RTCPeerConnection);
    const carrier = new WebRtcCarrier({host: port, trackers: [tracker.url],
        iceServers: []});
    const identity = randomIdentity();
    const messenger = new Messenger({identity, carriers: [carrier],
        retryMs: 1000});
    const received = [];
    messenger.onMessage((m) => received.push(m.body.text));
    await messenger.start();
    await waitFor(() => carrier.status().ready, 'the tracker');
    return {messenger, carrier, host, received, address: identity.address};
}

test('Two people chat over WebRTC, found through a tracker', async (t) => {
    const tracker = await startTracker();
    const alice = await peer(tracker);
    const bob = await peer(tracker);
    t.after(async () => {
        await Promise.all([alice.messenger.stop(), bob.messenger.stop()]);
        await tracker.close();
    });
    for (let i = 0; i < 5; i++) {
        await alice.messenger.send(bob.address, 'chat', {text: 'a' + i});
    }
    await waitFor(() => bob.received.length === 5, 'alice\'s messages');
    for (let i = 0; i < 5; i++) {
        await bob.messenger.send(alice.address, 'chat', {text: 'b' + i});
    }
    await waitFor(() => alice.received.length === 5 &&
        alice.messenger.outbox.size === 0 &&
        bob.messenger.outbox.size === 0, 'bob\'s messages and receipts');
    assert.deepEqual(bob.received.sort(), ['a0', 'a1', 'a2', 'a3', 'a4']);
    assert.deepEqual(alice.received.sort(), ['b0', 'b1', 'b2', 'b3', 'b4']);
    // bob answered over alice's connection instead of seeking her
    assert.equal(alice.host.connections.size, 1);
    assert.equal(bob.host.connections.size, 1);
    assert.ok(tracker.stats.answers >= 1);
});

test('A browser slow to gather candidates still gets its offers out',
    async (t) => {
        // Core asks again every few seconds while a message waits; asking
        // again must not throw away offers that are still gathering
        const tracker = await startTracker();
        const alice = await peer(tracker, SlowGathering);
        const bob = await peer(tracker);
        t.after(async () => {
            await Promise.all([alice.messenger.stop(), bob.messenger.stop()]);
            await tracker.close();
        });
        await alice.messenger.send(bob.address, 'chat', {text: 'slow'});
        await waitFor(() => bob.received.length === 1, 'alice\'s message',
            20000);
        assert.ok(tracker.stats.offers >= 1);
    });

test('A 1 MiB frame crosses in 64 KiB chunks', async (t) => {
    const tracker = await startTracker();
    const a = await hostPort();
    const b = await hostPort();
    const alice = new WebRtcCarrier({host: a.port, trackers: [tracker.url]});
    const bob = new WebRtcCarrier({host: b.port, trackers: [tracker.url]});
    t.after(async () => {
        await Promise.all([alice.stop(), bob.stop()]);
        await tracker.close();
    });
    const bobTopic = crypto.randomBytes(32);
    await alice.start(crypto.randomBytes(32));
    await bob.start(bobTopic);
    await waitFor(() => alice.status().ready && bob.status().ready,
        'the tracker');
    const got = [];
    bob.onFrame((envelope) => got.push(envelope));
    const sent = [];
    const chunks = [];
    const post = a.port.postMessage;
    a.port.postMessage = (msg) => {
        if (msg.type === 'send') {
            chunks.push(msg.data.length);
        }
        post(msg);
    };
    // The largest frame (wire.js), then a small one behind it
    sent.push(crypto.randomBytes(1024 * 1024));
    sent.push(crypto.randomBytes(100));
    for (const envelope of sent) {
        alice.send(bobTopic, envelope);
    }
    await waitFor(() => got.length === 2, 'both frames');
    assert.ok(got[0].equals(sent[0]) && got[1].equals(sent[1]));
    assert.ok(Math.max(...chunks) <= 64 * 1024);
});

test('People seeking the same person never connect to each other',
    async (t) => {
        const tracker = await startTracker();
        const hosts = [await hostPort(), await hostPort()];
        const carriers = hosts.map(({port}) => new WebRtcCarrier({host: port,
            trackers: [tracker.url]}));
        t.after(async () => {
            await Promise.all(carriers.map((c) => c.stop()));
            await tracker.close();
        });
        for (const carrier of carriers) {
            await carrier.start(crypto.randomBytes(32));
        }
        await waitFor(() => carriers.every((c) => c.status().ready),
            'the tracker');
        // Both write to someone who is not there
        const absent = crypto.randomBytes(32);
        for (const carrier of carriers) {
            carrier.send(absent, Buffer.from('hello'));
        }
        // The second one's offers reach the first (the first was alone)
        await waitFor(() => tracker.stats.offers >= 1, 'an offer between them');
        await new Promise((resolve) => setTimeout(resolve, 500));
        assert.equal(tracker.stats.answers, 0);
        assert.deepEqual(hosts.map(({host}) => host.connections.size),
            [0, 0]);
    });

test('The tracker sees an info hash, not the topic', () => {
    const topic = crypto.randomBytes(32);
    const infoHash = WebRtcCarrier.infoHashOf(topic);
    assert.match(infoHash, /^[0-9a-f]{40}$/);
    assert.ok(!topic.toString('hex').includes(infoHash.slice(0, 8)));
    assert.equal(WebRtcCarrier.infoHashOf(topic), infoHash);
});
