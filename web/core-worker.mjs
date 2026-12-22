/* Copyright (c) 2026 Zenin Easa Panthakkalakath */

// HexHoot Core in a web worker: the web build's counterpart of
// modules/Core/main.js (docs/design/web-version.md). The same Core, Crypto
// and Protocol code runs here, bundled with web/shims in place of Node's
// modules. The page (bridge.mjs) sends one 'init' message with a MessagePort
// to the WebRTC host, which runs in the page because workers have no
// RTCPeerConnection. Then:
//   request:  {id, method, args}
//   response: {id, result} or {id, error, code, problems}
//   event:    {event: {...}}
//   startup failure: {fatal: message, code}

import {Buffer} from 'buffer';
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import {useSqlitePool} from './shims/sqlite.mjs';
import browserSealer from './shims/sealer.mjs';
import Core from '../modules/Core/index.js';
import EncryptedStore from '../modules/Core/EncryptedStore.js';
import WebRtcCarrier from '../modules/Protocol/WebRtcCarrier.js';
import {rendererMethods} from '../modules/Core/constants.mjs';

let core = null;
let ready = null;

// The keyring expects Buffers, as from Electron's safeStorage
const sealer = {
    status: () => browserSealer.status(),
    seal: async (text) => Buffer.from(await browserSealer.seal(text)),
    unseal: (sealed) => browserSealer.unseal(sealed),
};

/**
 * The WebRTC host's MessagePort, in the shape WebRtcCarrier expects
 * (Electron's MessagePortMain: on, removeListener, postMessage)
 * @param {MessagePort} port the port
 * @return {Object} the adapter
 */
function hostAdapter(port) {
    const listeners = new Map();
    port.start();
    return {
        postMessage: (msg) => port.postMessage(msg),
        on(type, func) {
            const listener = (event) => func({data: event.data});
            listeners.set(func, listener);
            port.addEventListener(type, listener);
        },
        removeListener(type, func) {
            port.removeEventListener(type, listeners.get(func));
            listeners.delete(func);
        },
    };
}

/**
 * Open storage and start Core
 * @param {Object} config from the page
 * @param {Array} [config.trackers] WebTorrent trackers
 * @param {Array} [config.iceServers] RTCIceServer objects
 * @param {Object} [config.scryptParams] tests on this computer only
 * @param {string} config.version the app's version
 * @param {MessagePort} hostPort the WebRTC host
 */
async function init(config, hostPort) {
    const sqlite3 = await sqlite3InitModule();
    const handle = globalThis.FileSystemFileHandle?.prototype;
    if (!handle || !('createSyncAccessHandle' in handle)) {
        throw new Error('this browser cannot keep files (OPFS)');
    }
    let pool;
    try {
        pool = await sqlite3.installOpfsSAHPoolVfs({name: 'hexhoot'});
    } catch (err) {
        // Only a locked file means another tab holds them: Chromium and
        // Firefox say NoModificationAllowedError, WebKit InvalidStateError.
        // Anything else (Safari's private browsing has no OPFS) is shown.
        if (!['NoModificationAllowedError', 'InvalidStateError']
            .includes(err?.name)) {
            throw err;
        }
        const busy = new Error('HexHoot is already open in another tab');
        busy.code = 'OPEN_ELSEWHERE';
        throw busy;
    }
    useSqlitePool(pool);
    const host = hostAdapter(hostPort);
    core = new Core({
        store: new EncryptedStore('/hexhoot.sqlite3'),
        keyringFile: '/keyring.json',
        sealer,
        scryptParams: config.scryptParams,
        version: config.version,
        carriers: () => [new WebRtcCarrier({host, trackers: config.trackers,
            iceServers: config.iceServers})],
    });
    core.onEvent((event) => self.postMessage({event}));
    await core.start();
}

self.onmessage = async ({data, ports}) => {
    if (data?.type === 'init' && !ready) {
        ready = init(data.config, ports[0]);
        ready.catch((err) => self.postMessage({fatal: err.message,
            code: err.code}));
        return;
    }
    const {id, method, args} = data || {};
    try {
        await ready;
        if (!rendererMethods.includes(method) || !Array.isArray(args)) {
            throw new Error('Unknown method: ' + method);
        }
        const result = await core[method](...args);
        self.postMessage({id, result});
    } catch (err) {
        self.postMessage({id, error: err.message, code: err.code,
            problems: err.problems});
    }
};
