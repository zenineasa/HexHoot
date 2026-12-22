/* Copyright (c) 2022-2026 Zenin Easa Panthakkalakath */

const {
    app, BrowserWindow, ipcMain, MessageChannelMain, protocol, session, shell,
    utilityProcess, safeStorage,
} = require('electron');
const fs = require('fs/promises');
const path = require('path');
const imagePack = require('../ImagePack');
const testHooks = require('./testHooks');
const createSealer = require('./sealer');
const {links: socialLinks} = require('../Social/links.json');

// The renderer is served from app://hexhoot/modules/..., which gives it a
// proper origin for ES modules and the CSP 'self'.
const appOrigin = 'app://hexhoot';
const modulesDir = path.join(__dirname, '..');
const contentTypes = {
    '.html': 'text/html',
    '.mjs': 'text/javascript',
    '.css': 'text/css',
    '.json': 'application/json',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.woff2': 'font/woff2',
};
// Links the renderer may open in the system browser
const externalLinks = new Set(socialLinks.map(([, url]) => url));

// Tests run every peer on this computer with no STUN server: let WebRTC
// show 127.0.0.1 instead of a random .local name, which needs mDNS (often
// missing in CI). Real users keep their local addresses hidden.
if (!app.isPackaged && process.argv.includes('--interaction-test')) {
    app.commandLine.appendSwitch('disable-features',
        'WebRtcHideLocalIpsWithMdns');
}

protocol.registerSchemesAsPrivileged([{
    scheme: 'app',
    privileges: {standard: true, secure: true, supportFetchAPI: true},
}]);

let core = null;
// The hidden window that holds WebRTC connections for Core, if that
// carrier is on (WebRtc/host.mjs)
let webRtcHost = null;
const sealer = createSealer(safeStorage);
let quitting = false;

/**
 * Serve the renderer's files. Only files under modules/ with one of the
 * listed types are served; Core's and main's .js files are not.
 * @param {Request} request the request
 * @return {Response} the response
 */
async function serveAppFile(request) {
    const url = new URL(request.url);
    const file = path.join(modulesDir, '..',
        decodeURIComponent(url.pathname));
    const type = contentTypes[path.extname(file)];
    if (url.host !== 'hexhoot' || !type ||
        !file.startsWith(modulesDir + path.sep)) {
        return new Response('Not found', {status: 404});
    }
    try {
        return new Response(await fs.readFile(file),
            {headers: {'Content-Type': type}});
    } catch (err) {
        return new Response('Not found', {status: 404});
    }
}

/**
 * @param {string} url a link
 * @return {boolean} whether it is a plain http(s) link, without credentials
 */
function isWebLink(url) {
    try {
        const parsed = new URL(url);
        return (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
            !parsed.username && !parsed.password;
    } catch (err) {
        return false;
    }
}

/**
 * Start Core (storage, protocol and networking) in a utilityProcess. If it
 * exits unexpectedly, it is started again and the windows reload, which
 * makes them reconnect.
 */
function startCore() {
    core = utilityProcess.fork(path.join(__dirname, '..', 'Core', 'main.js'),
        [], {serviceName: 'HexHoot Core'});
    const config = Object.assign({
        userData: app.getPath('userData'),
        version: app.getVersion(),
    }, testHooks(app));
    // Off by default until it has been tried on real networks
    // (docs/design/web-version.md, phase W2)
    const ports = (config.transports || []).includes('webrtc') ?
        [startWebRtcHost()] : [];
    core.postMessage({type: 'init', config}, ports);
    // safeStorage only works here; Core asks for it (Core/main.js)
    core.on('message', async function(message) {
        if (!message || message.type !== 'sealer') {
            return;
        }
        const reply = {type: 'sealer-result', id: message.id};
        try {
            if (message.op === 'status') {
                reply.result = await sealer.status();
            } else if (message.op === 'seal') {
                reply.result = new Uint8Array(
                    await sealer.seal(String(message.data)));
            } else if (message.op === 'unseal') {
                reply.result = await sealer.unseal(
                    Buffer.from(message.data));
            } else {
                throw new Error('Unknown operation');
            }
        } catch (err) {
            reply.error = err.message;
        }
        core.postMessage(reply);
    });
    core.on('exit', function(code) {
        if (quitting) {
            return;
        }
        console.error('Core exited with code ' + code + '; restarting');
        startCore();
        // Reloading reconnects the windows; the page says what happened
        for (const win of appWindows()) {
            win.loadURL(appOrigin + '/modules/Main/index.html?restarted=1');
        }
    });
}

/**
 * Load (or reload) the hidden WebRTC host window and give it a channel to
 * Core. It is sandboxed like the app's window, never shown, and sees only
 * info hashes and ciphertext.
 * @return {MessagePortMain} Core's end of the channel
 */
function startWebRtcHost() {
    if (!webRtcHost || webRtcHost.isDestroyed()) {
        webRtcHost = new BrowserWindow({
            show: false,
            webPreferences: {
                preload: path.join(__dirname, '..', 'WebRtc', 'preload.js'),
                contextIsolation: true,
                sandbox: true,
                nodeIntegration: false,
                // Hidden windows are throttled otherwise
                backgroundThrottling: false,
            },
        });
        lockDown(webRtcHost.webContents, false);
    }
    const {port1, port2} = new MessageChannelMain();
    const contents = webRtcHost.webContents;
    contents.once('did-finish-load', () =>
        contents.postMessage('webrtc:port', null, [port2]));
    webRtcHost.loadURL(appOrigin + '/modules/WebRtc/host.html');
    return port1;
}

/** @return {Array} the app's own windows, without the WebRTC host */
function appWindows() {
    return BrowserWindow.getAllWindows().filter((win) => win !== webRtcHost);
}

/**
 * Keep a window on the app's own page: no navigation, no new windows, no
 * webviews
 * @param {WebContents} contents the window's contents
 * @param {boolean} openLinks whether web links open in the system browser
 */
function lockDown(contents, openLinks) {
    contents.setWindowOpenHandler(function({url}) {
        if (openLinks && (externalLinks.has(url) || isWebLink(url))) {
            shell.openExternal(url);
        }
        return {action: 'deny'};
    });
    contents.on('will-navigate', function(event) {
        event.preventDefault();
    });
    contents.on('will-attach-webview', function(event) {
        event.preventDefault();
    });
}

/**
 * Give a renderer its own channel to Core
 * @param {IpcMainEvent} event the renderer's 'core:connect' request
 */
function connectRendererToCore(event) {
    // Only the app's own top-level page may talk to Core
    const frame = event.senderFrame;
    if (!frame || frame !== event.sender.mainFrame ||
        !frame.url.startsWith(appOrigin + '/modules/Main/')) {
        return;
    }
    const {port1, port2} = new MessageChannelMain();
    core.postMessage({type: 'connect'}, [port1]);
    frame.postMessage('core:port', null, [port2]);
}

/**
 * Creates CEF window in which the app runs
 */
function createWindow() {
    const win = new BrowserWindow({
        width: 800,
        height: 600,
        minWidth: 640,
        minHeight: 480,
        // The night theme's background, so nothing flashes white
        backgroundColor: '#0d0f1a',
        title: 'HexHoot',
        icon: imagePack.getPath('branding.favicon'),
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
        },
    });
    // The app is a single page; never navigate away from it or open new
    // windows. Web links open in the system browser: the social links, and
    // http(s) links from messages, which the page opens only after showing
    // the full address and asking (Chain.confirmLink).
    lockDown(win.webContents, true);
    // The hidden WebRTC host is a window too: quit when the last one the
    // user sees is closed (except on macOS, as usual)
    win.on('closed', () => {
        if (process.platform !== 'darwin' && appWindows().length === 0) {
            app.quit();
        }
    });

    win.maximize();
    win.loadURL(appOrigin + '/modules/Main/index.html');
}

app.whenReady().then(() => {
    protocol.handle('app', serveAppFile);
    // Notifications and copying our address are the only permissions
    // the app uses.
    const allowed = new Set(['notifications', 'clipboard-sanitized-write']);
    session.defaultSession.setPermissionRequestHandler(
        (webContents, permission, callback) =>
            callback(allowed.has(permission)));
    session.defaultSession.setPermissionCheckHandler(
        (webContents, permission) => allowed.has(permission));

    startCore();
    ipcMain.on('core:connect', connectRendererToCore);
    createWindow();

    app.on('activate', () => {
        if (appWindows().length === 0) {
            createWindow();
        }
    });
});

app.on('before-quit', () => {
    quitting = true;
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
        app.quit();
    }
});
