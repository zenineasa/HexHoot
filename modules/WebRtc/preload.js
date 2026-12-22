/* Copyright (c) 2026 Zenin Easa Panthakkalakath */

// Runs sandboxed before the hidden WebRTC host page. It passes the page the
// MessagePort to Core that the main process sends, and nothing else.

const {ipcRenderer} = require('electron');

ipcRenderer.on('webrtc:port', (event) => {
    window.postMessage('webrtc:port', '*', event.ports);
});
