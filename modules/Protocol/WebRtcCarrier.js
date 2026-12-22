/* Copyright (c) 2026 Zenin Easa Panthakkalakath */

const crypto = require('node:crypto');
const wire = require('./wire');
const {encodeParts} = require('../Crypto/primitives');

// Public WebTorrent trackers: the meeting point, so the project runs no
// server (docs/design/web-version.md). They pass offers and answers only.
const defaultTrackers = [
    'wss://tracker.openwebtorrent.com',
    'wss://tracker.webtorrent.dev',
    'wss://tracker.files.fm:7073/announce',
];
// Public STUN servers tell each side its public address; there is no TURN
const defaultIceServers = [
    {urls: 'stun:stun.l.google.com:19302'},
    {urls: 'stun:stun.cloudflare.com:3478'},
];
// Browsers cap a data channel message at 256 KiB; frames can be 1 MiB
const chunkBytes = 64 * 1024;
// Envelopes kept per topic while nobody serving it is connected
const maxQueuedPerTopic = 1000;
// How often a topic with queued envelopes is sought again, at most; the
// host replaces a seek this old with fresh offers (WebRtc/host.mjs)
const refreshMs = 5000;

/**
 * Where a topic's owner waits on the trackers. Unlinkable to the DHT topic
 * without knowing it; the trackers never see an address or key.
 * @param {Buffer} topic 32 bytes
 * @return {string} the 20-byte info hash, as hex
 */
function infoHashOf(topic) {
    return crypto.createHash('sha512')
        .update(encodeParts('hexhoot/v2/webrtc', Buffer.from(topic)))
        .digest().subarray(0, 20).toString('hex');
}

/**
 * Carries v2 envelopes over WebRTC data channels. The connections live in
 * the WebRTC host (WebRtc/host.mjs), a hidden window in the desktop app,
 * reached over a MessagePort; this side does the framing and routing, like
 * DhtCarrier. Everything it sends is end-to-end encrypted already.
 */
class WebRtcCarrier {
    /**
     * @param {Object} options
     * @param {Object} options.host a MessagePort (Electron's MessagePortMain
     * API: postMessage, on and removeListener) to the WebRTC host
     * @param {Array} [options.trackers] ws(s):// tracker addresses
     * @param {Array} [options.iceServers] RTCIceServer objects; [] for none
     * @param {function} [options.log] logger
     */
    constructor(options) {
        this.name = 'webrtc';
        this.host = options.host;
        this.trackers = options.trackers || defaultTrackers;
        this.iceServers = options.iceServers || defaultIceServers;
        this.log = options.log || function() {};
        this.handler = function() {};
        this.listener = null;
        this.connectedTrackers = 0;
        this.links = new Map(); // connection id -> {link, decoder}
        this.routes = new Map(); // topic hex -> Set of links
        this.queues = new Map(); // topic hex -> [envelope]
        this.sought = new Map(); // info hash -> {topic, at}
    }

    /** @param {function} func (envelope, link) for each received frame */
    onFrame(func) {
        this.handler = func;
    }

    /** @param {function} func called for each new connection */
    onPeer(func) {
        this.peerHandler = func;
    }

    /** @param {Buffer} topic our topic; its info hash is where we wait */
    async start(topic) {
        await this.stop();
        this.listener = ({data}) => this.fromHost(data);
        this.host.on('message', this.listener);
        this.host.postMessage({type: 'start', infoHash: infoHashOf(topic),
            trackers: this.trackers, iceServers: this.iceServers});
    }

    /** @return {Object} {name, ready}; ready once a tracker is reached */
    status() {
        return {name: this.name, ready: Boolean(this.listener) &&
            this.connectedTrackers > 0};
    }

    /** @param {Object} msg a message from the host */
    fromHost(msg) {
        if (!msg || typeof msg !== 'object') {
            return;
        }
        if (msg.type === 'trackers') {
            this.connectedTrackers = Number(msg.connected) || 0;
        } else if (msg.type === 'open') {
            this.opened(msg.id, msg.infoHash);
        } else if (msg.type === 'data') {
            const entry = this.links.get(msg.id);
            try {
                entry?.decoder.push(Buffer.from(msg.data));
            } catch (err) {
                this.close(msg.id); // oversized frame
            }
        } else if (msg.type === 'closed') {
            this.forget(msg.id);
        }
    }

    /**
     * A data channel opened
     * @param {number} id the host's connection id
     * @param {string} infoHash the hash it was found on
     */
    opened(id, infoHash) {
        const link = {
            via: 'webrtc',
            broadcast: false,
            reply: (envelope) => this.write(id, envelope),
            bind: (topic) => this.route(topic, link),
        };
        const decoder = new wire.FrameDecoder((envelope) =>
            this.handler(envelope, link));
        this.links.set(id, {link, decoder});
        // A connection we sought serves that topic
        const sought = this.sought.get(infoHash);
        if (sought) {
            this.sought.delete(infoHash);
            this.route(sought.topic, link);
        }
        this.peerHandler?.();
    }

    /**
     * Frame an envelope and send it in chunks the data channel accepts
     * @param {number} id the connection
     * @param {Buffer} envelope the envelope
     */
    write(id, envelope) {
        if (!this.links.has(id)) {
            return;
        }
        const frame = wire.encodeFrame(envelope);
        for (let i = 0; i < frame.length; i += chunkBytes) {
            this.host.postMessage({type: 'send', id,
                data: new Uint8Array(frame.subarray(i, i + chunkBytes))});
        }
    }

    /** @param {number} id a connection to close */
    close(id) {
        this.host.postMessage({type: 'close', id});
        this.forget(id);
    }

    /** @param {number} id a connection that is gone */
    forget(id) {
        const entry = this.links.get(id);
        if (entry) {
            this.links.delete(id);
            for (const links of this.routes.values()) {
                links.delete(entry.link);
            }
        }
    }

    /**
     * Send a topic's envelopes over a link from now on
     * @param {Buffer} topic the topic
     * @param {Object} link a link from opened()
     */
    route(topic, link) {
        const key = Buffer.from(topic).toString('hex');
        if (!this.routes.has(key)) {
            this.routes.set(key, new Set());
        }
        this.routes.get(key).add(link);
        for (const envelope of this.queues.get(key)?.splice(0) || []) {
            link.reply(envelope);
        }
    }

    /**
     * Send an envelope to whoever owns a topic; queued until connected
     * @param {Buffer} topic the topic
     * @param {Buffer} envelope the envelope
     */
    send(topic, envelope) {
        if (!this.listener) {
            return;
        }
        const key = Buffer.from(topic).toString('hex');
        const links = this.routes.get(key);
        if (links && links.size > 0) {
            links.values().next().value.reply(envelope);
            return; // one connection is enough
        }
        const queue = this.queues.get(key) || [];
        if (queue.length >= maxQueuedPerTopic) {
            queue.shift();
        }
        queue.push(envelope);
        this.queues.set(key, queue);
        const infoHash = infoHashOf(topic);
        const sought = this.sought.get(infoHash);
        if (!sought || Date.now() - sought.at > refreshMs) {
            this.sought.set(infoHash, {topic: Buffer.from(topic),
                at: Date.now()});
            this.host.postMessage({type: 'seek', infoHash});
        }
    }

    /** Close every connection and leave the trackers */
    async stop() {
        if (this.listener) {
            this.host.removeListener('message', this.listener);
            this.listener = null;
            this.host.postMessage({type: 'stop'});
        }
        this.connectedTrackers = 0;
        this.links.clear();
        this.routes.clear();
        this.queues.clear();
        this.sought.clear();
    }
}

module.exports = WebRtcCarrier;
module.exports.infoHashOf = infoHashOf;
module.exports.defaultTrackers = defaultTrackers;
module.exports.defaultIceServers = defaultIceServers;
