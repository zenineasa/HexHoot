/* Copyright (c) 2026 Zenin Easa Panthakkalakath */

// The hidden window's script: the preload hands over a MessagePort to Core,
// and the host runs on it.

import {WebRtcHost} from './host.mjs';

let host = null;
window.addEventListener('message', (event) => {
    if (event.source !== window || event.data !== 'webrtc:port' ||
        event.ports.length !== 1) {
        return;
    }
    const port = event.ports[0];
    host?.stop();
    host = new WebRtcHost({emit: (msg) => port.postMessage(msg)});
    port.onmessage = ({data}) => host.handle(data);
});
