/* Copyright (c) 2026 Zenin Easa Panthakkalakath */

// A STUN server on this computer for tests, so they never touch the public
// ones. It answers Binding requests (RFC 5389) with the address it sees.
// Browsers that hide their host addresses behind .local names (WebKit always
// does) still give a "server reflexive" candidate with the real address this
// way, as they do with a public STUN server.

const dgram = require('node:dgram');
const os = require('node:os');

const magic = 0x2112a442;

/**
 * This computer's network address, the kind peers offer as their host
 * candidates; 127.0.0.1 if it has none. A browser may not reach loopback
 * from a socket bound to its network interface (macOS CI runners).
 * @return {string} an IPv4 address
 */
function localAddress() {
    for (const addresses of Object.values(os.networkInterfaces())) {
        const found = addresses.find((a) => a.family === 'IPv4' &&
            !a.internal);
        if (found) {
            return found.address;
        }
    }
    return '127.0.0.1';
}

/**
 * Start a STUN server. It answers only this computer: a request from
 * elsewhere is ignored.
 * @return {Promise<Object>} {url, close()}
 */
async function startStun() {
    const host = localAddress();
    const own = new Set(Object.values(os.networkInterfaces()).flat()
        .map((a) => a.address));
    const socket = dgram.createSocket('udp4');
    await new Promise((resolve, reject) => {
        socket.once('error', reject);
        socket.bind(0, host, resolve);
    });
    socket.on('message', (msg, from) => {
        // A Binding request: type 0x0001, the magic cookie, 12-byte id
        if (msg.length < 20 || msg.readUInt16BE(0) !== 0x0001 ||
            msg.readUInt32BE(4) !== magic || from.family !== 'IPv4' ||
            !own.has(from.address)) {
            return;
        }
        const reply = Buffer.alloc(32);
        reply.writeUInt16BE(0x0101, 0); // Binding success
        reply.writeUInt16BE(12, 2); // one attribute
        msg.copy(reply, 4, 4, 20); // cookie and transaction id
        reply.writeUInt16BE(0x0020, 20); // XOR-MAPPED-ADDRESS
        reply.writeUInt16BE(8, 22);
        reply.writeUInt16BE(0x0001, 24); // IPv4
        reply.writeUInt16BE(from.port ^ (magic >>> 16), 26);
        const ip = from.address.split('.').reduce((n, b) => n * 256 + +b, 0);
        reply.writeUInt32BE((ip ^ magic) >>> 0, 28);
        socket.send(reply, from.port, from.address);
    });
    return {
        url: `stun:${host}:${socket.address().port}`,
        close: () => new Promise((resolve) => socket.close(resolve)),
    };
}

module.exports = {startStun};
