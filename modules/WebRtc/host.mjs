/* Copyright (c) 2026 Zenin Easa Panthakkalakath */

// The WebRTC host (docs/design/web-version.md). It finds peers through
// public WebTorrent trackers, holds the RTCPeerConnections and moves bytes.
// Framing, routing and all encryption are Core's (Protocol/WebRtcCarrier.js):
// the host sees info hashes and ciphertext, nothing else. It runs in a hidden
// window of the desktop app, and in the page of the web app.
//
// Core -> host:
//   {type: 'start', infoHash, trackers, iceServers}  listen on our hash
//   {type: 'seek', infoHash}     try to connect to whoever owns that hash
//   {type: 'send', id, data}     bytes for a connection
//   {type: 'close', id}
//   {type: 'stop'}
// host -> Core:
//   {type: 'open', id, infoHash, seeker}   a data channel is open
//   {type: 'data', id, data}               bytes from a connection
//   {type: 'closed', id}
//   {type: 'trackers', connected}          how many trackers we reach
//
// Signalling is the WebTorrent tracker protocol, unchanged: the owner of a
// hash announces on it and answers offers there; a seeker announces with
// offers on the owner's hash. Only the owner answers, so two people seeking
// the same person never connect to each other.

// Offers per seek and tracker: the tracker gives each to one random peer
// of the swarm, which may be another seeker
const offersPerSeek = 3;
// An offer that nobody answered in this time is dropped. Answers come in
// seconds.
const offerTtlMs = 15000;
// A tracker hands offers out only when they are announced, so offers made
// while the person was away never reach them. A seek whose offers went out
// this long ago is replaced by fresh offers when Core asks again; one still
// gathering is not, or a browser slow to gather would never send any.
const reofferMs = 5000;
// How long to wait for ICE candidates before sending what we have
const gatherMs = 5000;
// Announces are repeated so the tracker keeps us in its swarm
const announceMs = 60000;
// Waits before reconnecting to a tracker, growing on each failure
const reconnectMs = [1000, 2000, 5000, 10000, 30000];
// Offers being answered at once; more are ignored (a flood)
const maxAnswering = 32;
// A connection that lost its peer for this long is closed, so Core seeks
// them again instead of writing into it. Browsers wait some 30 seconds
// before calling it failed; a browser that quit leaves it hanging that long.
const disconnectedMs = 4000;

/**
 * @param {string} hex an even number of hex digits
 * @return {string} the bytes as a "binary string", as trackers expect
 */
function hexToBinary(hex) {
    let out = '';
    for (let i = 0; i < hex.length; i += 2) {
        out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
    }
    return out;
}

/**
 * @param {number} length bytes
 * @return {string} random bytes as a binary string
 */
function randomBinary(length) {
    return String.fromCharCode(
        ...crypto.getRandomValues(new Uint8Array(length)));
}

/** One WebSocket tracker, reconnected when it drops */
class Tracker {
    /**
     * @param {WebRtcHost} host the host
     * @param {string} url ws:// or wss:// address
     */
    constructor(host, url) {
        this.host = host;
        this.url = url;
        this.ws = null;
        this.failures = 0;
        this.stopped = false;
        this.timer = null;
        this.connect();
    }

    /** Open the WebSocket */
    connect() {
        let ws;
        try {
            ws = new this.host.WebSocket(this.url);
        } catch (err) {
            this.retry();
            return;
        }
        this.ws = ws;
        ws.onopen = () => {
            this.failures = 0;
            this.host.trackerOpened(this);
        };
        ws.onmessage = (event) => {
            let msg;
            try {
                msg = JSON.parse(event.data);
            } catch (err) {
                return;
            }
            this.host.trackerMessage(this, msg);
        };
        ws.onclose = () => {
            if (this.ws === ws) {
                this.ws = null;
                this.host.trackersChanged();
                this.retry();
            }
        };
        ws.onerror = () => {}; // onclose follows
    }

    /** Reconnect after a wait */
    retry() {
        if (this.stopped) {
            return;
        }
        const wait = reconnectMs[Math.min(this.failures,
            reconnectMs.length - 1)];
        this.failures++;
        this.timer = setTimeout(() => this.connect(), wait);
    }

    /** @return {boolean} whether it is connected */
    get open() {
        return this.ws?.readyState === 1;
    }

    /** @param {Object} msg sent if connected */
    send(msg) {
        if (this.open) {
            this.ws.send(JSON.stringify(msg));
        }
    }

    /** Disconnect for good */
    stop() {
        this.stopped = true;
        clearTimeout(this.timer);
        const ws = this.ws;
        this.ws = null;
        ws?.close();
    }
}

export class WebRtcHost {
    /**
     * @param {Object} options
     * @param {function} options.emit receives the messages for Core
     * @param {function} [options.WebSocket] the WebSocket class
     * @param {function} [options.RTCPeerConnection] the RTCPeerConnection
     * class
     */
    constructor(options) {
        this.emit = options.emit;
        this.WebSocket = options.WebSocket || globalThis.WebSocket;
        this.RTCPeerConnection = options.RTCPeerConnection ||
            globalThis.RTCPeerConnection;
        this.trackers = [];
        this.connections = new Map(); // id -> {channel, pc}
        this.seeks = new Map(); // binary info hash -> seek
        this.pending = new Set(); // peer connections not open yet
        this.answering = 0;
        this.nextId = 1;
        this.listening = null;
        this.listeningHex = null;
        this.timer = null;
    }

    /** @param {Object} msg a message from Core */
    handle(msg) {
        if (!msg || typeof msg !== 'object') {
            return;
        }
        if (msg.type === 'start') {
            this.start(msg);
        } else if (msg.type === 'seek' && this.listening) {
            this.seek(String(msg.infoHash));
        } else if (msg.type === 'send') {
            const connection = this.connections.get(msg.id);
            if (connection?.channel.readyState === 'open') {
                connection.channel.send(msg.data);
            }
        } else if (msg.type === 'close') {
            this.drop(msg.id);
        } else if (msg.type === 'stop') {
            this.stop();
        }
    }

    /**
     * Listen on our info hash through the trackers
     * @param {Object} options
     * @param {string} options.infoHash 40 hex digits
     * @param {Array} options.trackers ws(s):// addresses
     * @param {Array} options.iceServers RTCIceServer objects
     */
    start({infoHash, trackers, iceServers}) {
        this.stop();
        this.peerId = randomBinary(20);
        this.listeningHex = String(infoHash);
        this.listening = hexToBinary(this.listeningHex);
        this.iceServers = Array.isArray(iceServers) ? iceServers : [];
        this.trackers = (trackers || []).map((url) => new Tracker(this, url));
        this.timer = setInterval(() => {
            for (const tracker of this.trackers) {
                this.announce(tracker);
            }
        }, announceMs);
        this.trackersChanged();
    }

    /** Close every connection and tracker */
    stop() {
        clearInterval(this.timer);
        for (const tracker of this.trackers) {
            tracker.stop();
        }
        this.trackers = [];
        for (const seek of this.seeks.values()) {
            clearTimeout(seek.timer);
        }
        this.seeks.clear();
        for (const pc of this.pending) {
            pc.close();
        }
        this.pending.clear();
        for (const {pc} of this.connections.values()) {
            pc.close();
        }
        this.connections.clear();
        this.listening = null;
    }

    /** Tell Core how many trackers we reach */
    trackersChanged() {
        this.emit({type: 'trackers', connected:
            this.trackers.filter((t) => t.open).length});
    }

    /** @param {Tracker} tracker a tracker that just connected */
    trackerOpened(tracker) {
        this.announce(tracker, 'started');
        this.trackersChanged();
    }

    /**
     * Announce on our own hash, so offers for us reach us
     * @param {Tracker} tracker the tracker
     * @param {string} [event] 'started' the first time
     */
    announce(tracker, event) {
        tracker.send({action: 'announce', info_hash: this.listening,
            peer_id: this.peerId, numwant: 0, uploaded: 0, downloaded: 0,
            left: 0, event, offers: []});
    }

    /** @return {RTCPeerConnection} a new peer connection */
    peerConnection() {
        const pc = new this.RTCPeerConnection({iceServers: this.iceServers});
        this.pending.add(pc);
        return pc;
    }

    /**
     * Wait until ICE gathering completes, or gatherMs
     * @param {RTCPeerConnection} pc the peer connection
     */
    gathered(pc) {
        if (pc.iceGatheringState === 'complete') {
            return Promise.resolve();
        }
        return new Promise((resolve) => {
            const timer = setTimeout(resolve, gatherMs);
            pc.addEventListener('icegatheringstatechange', () => {
                if (pc.iceGatheringState === 'complete') {
                    clearTimeout(timer);
                    resolve();
                }
            });
        });
    }

    /**
     * Try to connect to the owner of an info hash. A recent seek is left
     * alone; an older one is replaced. Core asks again while it has
     * something to send.
     * @param {string} infoHash 40 hex digits
     */
    seek(infoHash) {
        const hash = hexToBinary(infoHash);
        const open = this.trackers.filter((t) => t.open);
        if (hash === this.listening || !open.length) {
            return;
        }
        if (this.seeks.has(hash)) {
            const sentAt = this.seeks.get(hash).sentAt;
            if (!sentAt || Date.now() - sentAt < reofferMs) {
                return;
            }
            this.endSeek(hash);
        }
        const seek = {infoHash, offers: new Map(), sentAt: 0};
        // Gathering can take gatherMs; then the offers wait offerTtlMs
        seek.timer = setTimeout(() => this.endSeek(hash),
            gatherMs + offerTtlMs);
        this.seeks.set(hash, seek);
        for (const tracker of open) {
            this.offer(tracker, hash, seek).catch(() => {});
        }
    }

    /**
     * Send offers for a seek through one tracker
     * @param {Tracker} tracker the tracker
     * @param {string} hash binary info hash
     * @param {Object} seek the seek
     */
    async offer(tracker, hash, seek) {
        // All at once: each may wait gatherMs for its candidates
        const offers = await Promise.all(Array.from({length: offersPerSeek},
            async () => {
                const pc = this.peerConnection();
                const channel = pc.createDataChannel('hexhoot',
                    {ordered: true});
                const offerId = randomBinary(20);
                seek.offers.set(offerId, {pc});
                channel.onopen = () => this.seekOpened(hash, pc, channel);
                await pc.setLocalDescription(await pc.createOffer());
                await this.gathered(pc);
                return {offer: {type: 'offer', sdp: pc.localDescription.sdp},
                    offer_id: offerId};
            }));
        if (this.seeks.get(hash) !== seek) {
            return; // already connected, or given up
        }
        seek.sentAt ||= Date.now();
        tracker.send({action: 'announce', info_hash: hash,
            peer_id: this.peerId, numwant: offers.length, uploaded: 0,
            downloaded: 0, left: 1, event: 'started', offers});
    }

    /**
     * One of a seek's offers connected: keep it, drop the others
     * @param {string} hash binary info hash
     * @param {RTCPeerConnection} pc the peer connection
     * @param {RTCDataChannel} channel its open data channel
     */
    seekOpened(hash, pc, channel) {
        const seek = this.seeks.get(hash);
        this.adopt(pc, channel, seek?.infoHash, true);
        if (seek) {
            seek.offers.forEach((entry, offerId) => entry.pc === pc &&
                seek.offers.delete(offerId));
            this.endSeek(hash); // closes the other offers
        }
    }

    /**
     * Stop seeking: close unanswered offers and leave that swarm
     * @param {string} hash binary info hash
     */
    endSeek(hash) {
        const seek = this.seeks.get(hash);
        if (!seek) {
            return;
        }
        clearTimeout(seek.timer);
        this.seeks.delete(hash);
        for (const {pc} of seek.offers.values()) {
            this.pending.delete(pc);
            pc.close();
        }
        for (const tracker of this.trackers) {
            tracker.send({action: 'announce', info_hash: hash,
                peer_id: this.peerId, numwant: 0, uploaded: 0,
                downloaded: 0, left: 1, event: 'stopped'});
        }
    }

    /**
     * A message from a tracker: an offer for us, or an answer to ours
     * @param {Tracker} tracker the tracker
     * @param {Object} msg the message
     */
    trackerMessage(tracker, msg) {
        if (msg.action !== 'announce' || msg.peer_id === this.peerId) {
            return;
        }
        if (msg.offer && typeof msg.offer_id === 'string') {
            // Only the owner of a hash answers its offers
            if (msg.info_hash === this.listening &&
                this.answering < maxAnswering) {
                this.answer(tracker, msg).catch(() => {});
            }
        } else if (msg.answer && typeof msg.offer_id === 'string') {
            const entry = this.seeks.get(msg.info_hash)?.offers
                .get(msg.offer_id);
            if (entry && !entry.answered) {
                entry.answered = true;
                entry.pc.setRemoteDescription(msg.answer)
                    .catch(() => entry.pc.close());
            }
        }
    }

    /**
     * Answer an offer on our hash
     * @param {Tracker} tracker the tracker it came through
     * @param {Object} msg the offer
     */
    async answer(tracker, msg) {
        this.answering++;
        const pc = this.peerConnection();
        const timer = setTimeout(() => {
            if (this.pending.delete(pc)) {
                pc.close();
            }
        }, offerTtlMs);
        try {
            pc.ondatachannel = ({channel}) => {
                const open = () => {
                    clearTimeout(timer);
                    this.adopt(pc, channel, this.listeningHex, false);
                };
                if (channel.readyState === 'open') {
                    open();
                } else {
                    channel.onopen = open;
                }
            };
            await pc.setRemoteDescription(msg.offer);
            await pc.setLocalDescription(await pc.createAnswer());
            await this.gathered(pc);
            tracker.send({action: 'announce', info_hash: this.listening,
                peer_id: this.peerId, to_peer_id: msg.peer_id,
                answer: {type: 'answer', sdp: pc.localDescription.sdp},
                offer_id: msg.offer_id});
        } catch (err) {
            clearTimeout(timer);
            this.pending.delete(pc);
            pc.close();
        } finally {
            this.answering--;
        }
    }

    /**
     * A data channel is open: tell Core, and pass its bytes on
     * @param {RTCPeerConnection} pc the peer connection
     * @param {RTCDataChannel} channel the open channel
     * @param {string} infoHash 40 hex digits: whose hash it was found on
     * @param {boolean} seeker whether we opened it
     */
    adopt(pc, channel, infoHash, seeker) {
        if (!this.pending.delete(pc)) {
            return; // closed meanwhile
        }
        const id = this.nextId++;
        this.connections.set(id, {pc, channel});
        channel.binaryType = 'arraybuffer';
        channel.onmessage = (event) => {
            if (event.data instanceof ArrayBuffer) {
                this.emit({type: 'data', id, data:
                    new Uint8Array(event.data)});
            }
        };
        channel.onclose = () => this.drop(id);
        let timer = null;
        pc.addEventListener('connectionstatechange', () => {
            clearTimeout(timer);
            if (pc.connectionState === 'failed' ||
                pc.connectionState === 'closed') {
                this.drop(id);
            } else if (pc.connectionState === 'disconnected') {
                timer = setTimeout(() => this.drop(id), disconnectedMs);
            }
        });
        this.emit({type: 'open', id, infoHash, seeker});
    }

    /** @param {number} id a connection to close */
    drop(id) {
        const connection = this.connections.get(id);
        if (connection) {
            this.connections.delete(id);
            connection.pc.close();
            this.emit({type: 'closed', id});
        }
    }
}
