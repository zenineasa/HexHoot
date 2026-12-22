/* Copyright (c) 2026 Zenin Easa Panthakkalakath */

// A WebTorrent tracker on 127.0.0.1 for tests, so they never touch the
// public trackers. It speaks the part of the WebSocket protocol the WebRTC
// host uses (modules/WebRtc/host.mjs): announces join a swarm, each offer goes
// to one random other peer of its swarm, and an answer goes back to the peer
// that made the offer.

const {WebSocketServer} = require('ws');

/**
 * Start a tracker
 * @param {Object} [options]
 * @param {number} [options.port] 0 for any free port
 * @param {function} [options.log] called with a line for each message
 * @return {Promise<Object>} {url, stats, close()}
 */
async function startTracker(options = {}) {
    // Ids and hashes are 20 binary characters: show three, as hex
    const short = (text) => [...String(text)].slice(0, 3)
        .map((c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');
    const server = new WebSocketServer({host: '127.0.0.1',
        port: options.port || 0});
    await new Promise((resolve, reject) => {
        server.once('listening', resolve);
        server.once('error', reject);
    });
    const swarms = new Map(); // info_hash -> Map(peer_id -> socket)
    const peers = new Map(); // peer_id -> socket
    const stats = {announces: 0, offers: 0, answers: 0};

    server.on('connection', (socket) => {
        const joined = new Set(); // [info_hash, peer_id] keys of this socket
        socket.on('message', (raw) => {
            let msg;
            try {
                msg = JSON.parse(raw);
            } catch (err) {
                return;
            }
            if (msg.action !== 'announce' || typeof msg.info_hash !==
                'string' || typeof msg.peer_id !== 'string') {
                return;
            }
            const hash = msg.info_hash;
            options.log?.(`tracker: ${short(msg.peer_id)} ` +
                (msg.answer ? `answers ${short(msg.to_peer_id)}` :
                    `${msg.event || 'announce'} on ${short(hash)}` +
                    (msg.offers ? ` with ${msg.offers.length} offers to ` +
                        `${(swarms.get(hash)?.size || 0)} in its swarm` :
                        '')));
            peers.set(msg.peer_id, socket);
            if (msg.answer) {
                stats.answers++;
                peers.get(msg.to_peer_id)?.send(JSON.stringify({
                    action: 'announce', info_hash: hash, peer_id: msg.peer_id,
                    answer: msg.answer, offer_id: msg.offer_id}));
                return;
            }
            stats.announces++;
            if (!swarms.has(hash)) {
                swarms.set(hash, new Map());
            }
            const swarm = swarms.get(hash);
            if (msg.event === 'stopped') {
                swarm.delete(msg.peer_id);
                return;
            }
            swarm.set(msg.peer_id, socket);
            joined.add(JSON.stringify([hash, msg.peer_id]));
            const others = [...swarm.keys()].filter((id) =>
                id !== msg.peer_id).sort(() => Math.random() - 0.5);
            for (const [i, offer] of (msg.offers || []).entries()) {
                const to = others[i];
                if (!to) {
                    break;
                }
                stats.offers++;
                swarm.get(to).send(JSON.stringify({action: 'announce',
                    info_hash: hash, peer_id: msg.peer_id, offer: offer.offer,
                    offer_id: offer.offer_id}));
            }
            socket.send(JSON.stringify({action: 'announce', info_hash: hash,
                interval: 120, complete: swarm.size, incomplete: 0}));
        });
        socket.on('close', () => {
            for (const key of joined) {
                const [hash, peerId] = JSON.parse(key);
                if (swarms.get(hash)?.get(peerId) === socket) {
                    swarms.get(hash).delete(peerId);
                }
                if (peers.get(peerId) === socket) {
                    peers.delete(peerId);
                }
            }
        });
    });

    return {
        url: `ws://127.0.0.1:${server.address().port}`,
        stats,
        close: () => new Promise((resolve) => {
            for (const client of server.clients) {
                client.terminate();
            }
            server.close(() => resolve());
        }),
    };
}

module.exports = {startTracker};
