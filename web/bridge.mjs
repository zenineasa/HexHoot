/* Copyright (c) 2026 Zenin Easa Panthakkalakath */

// The web build's counterpart of modules/Main/preload.js and the main
// process: it starts Core in a worker (core-worker.mjs), runs the WebRTC host
// in the page (workers have no RTCPeerConnection), and gives the unchanged
// UI the same window.hexhoot it has in the desktop app. It runs before the
// UI's renderer.mjs.

import {WebRtcHost} from '../modules/WebRtc/host.mjs';

const local = ['127.0.0.1', 'localhost'].includes(location.hostname);
const query = new URLSearchParams(location.search);
const config = {version: __HEXHOOT_VERSION__};
// Test settings, only for a copy served from this computer (test/e2e)
if (local && query.has('tracker')) {
    config.trackers = query.getAll('tracker');
    config.iceServers = query.getAll('stun').map((urls) => ({urls}));
}
if (local && query.has('scryptN')) {
    config.scryptParams = {N: Number(query.get('scryptN')), r: 8, p: 1};
}

const worker = new Worker(new URL('./core-worker.js', import.meta.url),
    {type: 'module'});
const channel = new MessageChannel();
const host = new WebRtcHost({emit: (msg) => channel.port1.postMessage(msg)});
channel.port1.onmessage = ({data}) => host.handle(data);
worker.postMessage({type: 'init', config}, [channel.port2]);

const pending = new Map();
const eventListeners = [];
let nextId = 1;

worker.onmessage = ({data}) => {
    if (data.fatal) {
        // Core could not start: say so instead of a blank page
        document.title = 'HexHoot';
        document.body.textContent = data.code === 'OPEN_ELSEWHERE' ?
            'HexHoot is already open in another tab. Use that one, or ' +
            'close it and reload this one.' :
            'HexHoot could not start in this browser: ' + data.fatal;
        document.body.className = 'web-fatal';
        return;
    }
    if (data.event) {
        for (const func of eventListeners) {
            func(data.event);
        }
        return;
    }
    const request = pending.get(data.id);
    if (request) {
        pending.delete(data.id);
        if (Object.hasOwn(data, 'error')) {
            // As in preload.js: "[CODE:a,b] text"
            const details = Array.isArray(data.problems) ?
                ':' + data.problems.join(',') : '';
            request.reject(new Error(data.code ?
                `[${data.code}${details}] ${data.error}` : data.error));
        } else {
            request.resolve(data.result);
        }
    }
};

window.hexhoot = Object.freeze({
    core: Object.freeze({
        call(method, args) {
            if (typeof method !== 'string' || !Array.isArray(args)) {
                return Promise.reject(new Error('Invalid Core call'));
            }
            const id = nextId++;
            return new Promise((resolve, reject) => {
                pending.set(id, {resolve, reject});
                worker.postMessage({id, method, args});
            });
        },
        onEvent(func) {
            if (typeof func === 'function') {
                eventListeners.push(func);
            }
        },
    }),
});
