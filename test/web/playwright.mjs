/* Copyright (c) 2026 Zenin Easa Panthakkalakath */

// Opens the web build in a real browser engine through Playwright: Chromium,
// Firefox or WebKit (Safari's engine). The handle has the same shape as the
// desktop app's (test/e2e/driver.mjs), so a scenario can mix the two. The
// profile is a folder that outlives close(), so a restart keeps OPFS and
// IndexedDB, as reopening a tab does.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {chromium, firefox, webkit} from 'playwright';

const engines = {chromium, firefox, webkit};

/**
 * Settings per engine. All peers share this computer and use no STUN
 * server, so each must show its real host address in ICE candidates
 * instead of a .local name.
 */
const engineOptions = {
    chromium: {args: ['--disable-features=WebRtcHideLocalIpsWithMdns']},
    firefox: {firefoxUserPrefs: {
        'media.peerconnection.ice.obfuscate_host_addresses': false,
        'media.peerconnection.ice.loopback': true,
    }},
    webkit: {},
};

/**
 * Runs in the page before its own scripts: records each connection's ICE
 * candidates and states, and each tracker message (only its kind), in
 * window.__net, for the artifacts of a failed test
 */
function recordNetwork() {
    const log = window.__net = [];
    const note = (what) => log.push(`${Math.round(performance.now())}ms ` +
        what);
    // Tracker messages: their action and whether they carry offers or an
    // answer, never the SDP itself
    const kind = (data) => {
        try {
            const msg = JSON.parse(data);
            return [msg.action, msg.event, msg.offers ?
                `${msg.offers.length} offers` : '', msg.offer ? 'offer' : '',
            msg.answer ? 'answer' : '', msg.info_hash ? 'hash ' +
                [...msg.info_hash].slice(0, 3).map((c) => c.charCodeAt(0)
                    .toString(16).padStart(2, '0')).join('') : '']
                .filter(Boolean).join(' ');
        } catch (err) {
            return 'not JSON';
        }
    };
    const NativeSocket = window.WebSocket;
    window.WebSocket = class extends NativeSocket {
        /** @param {...*} args as WebSocket's */
        constructor(...args) {
            super(...args);
            note('ws connect ' + args[0]);
            this.addEventListener('open', () => note('ws open'));
            this.addEventListener('close', (e) => note('ws close ' + e.code));
            this.addEventListener('message', (e) => note('ws in ' +
                kind(e.data)));
        }

        /** @param {string} data a message */
        send(data) {
            note('ws out ' + kind(data));
            super.send(data);
        }
    };
    const Native = window.RTCPeerConnection;
    if (!Native) {
        return; // WebKit's Windows build has no WebRTC
    }
    let count = 0;
    window.RTCPeerConnection = class extends Native {
        /** @param {...*} args as RTCPeerConnection's */
        constructor(...args) {
            super(...args);
            const id = count++;
            const pc = (what) => note(`pc${id} ${what}`);
            pc('new ' + JSON.stringify(args[0]?.iceServers ?? []));
            this.addEventListener('icecandidate', (e) => pc('local ' +
                (e.candidate?.candidate || 'end of candidates')));
            this.addEventListener('iceconnectionstatechange', () =>
                pc('ice ' + this.iceConnectionState));
            this.addEventListener('connectionstatechange', () =>
                pc('connection ' + this.connectionState));
            const setRemote = this.setRemoteDescription.bind(this);
            this.setRemoteDescription = (desc) => {
                pc('remote ' + desc?.type);
                for (const line of (desc?.sdp || '').split('\r\n')) {
                    if (line.startsWith('a=candidate:')) {
                        pc('remote ' + line.slice(2));
                    }
                }
                return setRemote(desc);
            };
        }
    };
}

/**
 * Wait for a value
 * @param {function} get returns the value, or a falsy value to keep waiting
 * @param {string} what description for the timeout error
 * @param {number} timeout milliseconds
 * @return {*} the value
 */
async function poll(get, what, timeout) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
        const value = await Promise.race([get(),
            sleep(Math.max(end - Date.now(), 100), undefined, {ref: false})]);
        if (value) {
            return value;
        }
        await sleep(100);
    }
    throw new Error('Timed out waiting for ' + what);
}

/**
 * The browser engine the web tests use: HEXHOOT_WEB_BROWSER, or Chromium
 * @return {string} 'chromium', 'firefox' or 'webkit'
 */
export function webBrowser() {
    const name = process.env.HEXHOOT_WEB_BROWSER || 'chromium';
    if (!engines[name]) {
        throw new Error('HEXHOOT_WEB_BROWSER must be one of ' +
            Object.keys(engines).join(', '));
    }
    return name;
}

/**
 * Open the web build
 * @param {Object} options
 * @param {string} options.url the page
 * @param {string} [options.name] peer name, used in logs
 * @param {string} [options.userData] reuse this profile (a restart); it is
 * then kept on close
 * @param {string} [options.browser] 'chromium', 'firefox' or 'webkit'
 * @param {boolean} [options.clearStorage] empty the origin's OPFS first,
 * which WebKit on macOS keeps outside the profile
 * @return {Object} a handle like launchApp's
 */
export async function launchWebPage(options) {
    const name = options.name || 'web';
    const browser = options.browser || webBrowser();
    const userData = options.userData ||
        fs.mkdtempSync(path.join(os.tmpdir(), `hexhoot-${name}-`));
    const log = [];
    const errors = [];
    const dialogs = [];
    const context = await engines[browser].launchPersistentContext(userData,
        Object.assign({headless: true, viewport: {width: 1280, height: 800}},
            engineOptions[browser]));
    const close = async () => {
        await context.close().catch(() => {});
        if (!options.userData) {
            fs.rmSync(userData, {recursive: true, force: true,
                maxRetries: 10});
        }
    };

    try {
        await context.addInitScript(recordNetwork);
        const page = context.pages()[0] || await context.newPage();
        if (options.clearStorage) {
            // Another page of the same origin, before the app opens files
            // and before errors are counted (it is a 404)
            await page.goto(new URL('/clear-storage', options.url).href);
            await page.evaluate(`navigator.storage.getDirectory().then(
                async (dir) => { for await (const name of dir.keys()) {
                    await dir.removeEntry(name, {recursive: true}); } })`);
        }
        const onConsole = (where) => (msg) => {
            log.push(`[${where} ${msg.type()}] ${msg.text()}\n`);
            if (msg.type() === 'error') {
                errors.push(msg.text());
            }
        };
        page.on('console', onConsole('page'));
        page.on('worker', (worker) => worker.on('console',
            onConsole('worker')));
        page.on('pageerror', (err) => errors.push(err.stack || err.message));
        page.on('dialog', (dialog) => {
            dialogs.push(dialog.message());
            dialog.accept().catch(() => {});
        });
        await page.goto(options.url);

        /**
         * Evaluate an expression in the page; promises are awaited
         * @param {string} expression JavaScript
         * @param {number} [timeout] milliseconds
         * @return {*} the (JSON-serializable) result
         */
        const evaluate = (expression, timeout = 60000) => Promise.race([
            page.evaluate(expression),
            sleep(timeout, undefined, {ref: false}).then(() => {
                throw new Error(`No answer in ${timeout / 1000} s from ` +
                    `${name}: ${expression.slice(0, 200)}`);
            })]);
        const screenshot = () => page.screenshot();

        return {
            name,
            userData,
            browser,
            errors,
            dialogs,
            log,
            evaluate,
            waitFor: (expression, timeout = 15000) => poll(
                () => evaluate(expression).catch(() => undefined),
                `${name}: ${expression}`, timeout),
            click: (selector) => evaluate(
                `document.querySelector(${JSON.stringify(selector)}).click()`),
            type: (selector, value) => evaluate(`(() => {
                const el = document.querySelector(${JSON.stringify(selector)});
                el.value = ${JSON.stringify(value)};
                el.dispatchEvent(new Event('input', {bubbles: true}));
            })()`),
            core: (method, ...args) => evaluate(
                `window.hexhoot.core.call(${JSON.stringify(method)}, ` +
                `${JSON.stringify(args)})`),
            screenshot,
            killCore: () => false,
            resize: (width, height) => page.setViewportSize({width, height}),
            saveArtifacts: async (dir) => {
                fs.mkdirSync(dir, {recursive: true});
                fs.writeFileSync(path.join(dir, `${name}.log`), log.join(''));
                const network = await evaluate('window.__net', 5000)
                    .catch((err) => [String(err)]);
                fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(
                    {browser, errors, dialogs, network}, null, 2));
                try {
                    fs.writeFileSync(path.join(dir, `${name}.png`),
                        await screenshot());
                } catch (err) {
                    // The page may be gone; the log is still useful
                }
            },
            close,
        };
    } catch (err) {
        await close();
        err.message += '\n--- page log ---\n' + log.join('');
        throw err;
    }
}
