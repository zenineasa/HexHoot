/* Copyright (c) 2026 Zenin Easa Panthakkalakath */

// The web build's crypto (web/shims/crypto.mjs, over @noble) against
// Electron's BoringSSL: the protocol code is bundled the way the web build
// bundles it, then a "web" side and a "desktop" side must derive the same
// account, chat with each other, and read each other's backups. If this
// fails, web and desktop users are not one network.

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import * as esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, '../..');
const shim = (name) => path.join(root, 'web', 'shims', name);
const desktop = {
    ...require('../../modules/Crypto/Identity.js'),
    ...require('../../modules/Protocol/Messenger.js'),
    backup: require('../../modules/Crypto/backup.js'),
    Buffer,
};
// Cheap scrypt: the parameters are the same on both sides either way
const scryptParams = {N: 2 ** 14, r: 8, p: 1};

/** @return {Promise<Object>} the protocol code with the web's shims */
async function webBuild() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hexhoot-web-'));
    const outfile = path.join(dir, 'web.mjs');
    await esbuild.build({
        entryPoints: [path.join(root, 'test', 'web', 'entry.mjs')],
        outfile, bundle: true, format: 'esm', platform: 'neutral',
        mainFields: ['module', 'main'], logLevel: 'warning',
        inject: [shim('globals.mjs')],
        alias: {
            'buffer': shim('buffer.mjs'),
            'buffer-package':
                path.dirname(require.resolve('buffer/package.json')),
            'node:crypto': shim('crypto.mjs'),
            'node:os': shim('os.mjs'),
            'node:zlib': shim('zlib.mjs'),
        },
    });
    try {
        // A file:// URL: Windows paths (C:\...) are not valid import specifiers
        return await import(pathToFileURL(outfile).href);
    } finally {
        fs.rmSync(dir, {recursive: true, force: true});
    }
}

const web = await webBuild();

test('The web build uses its own Buffer, as in a browser', () => {
    assert.notEqual(web.Buffer, Buffer);
});

test('The same name and password give the same address', async () => {
    for (const [name, password] of [['Alice Liddell',
        'ThisIsProbablyAGoodPassword'], ['Zoë Ünïcödé',
        'ÜnïcödéPasswörd🔑12345']]) {
        const a = await desktop.Identity.fromCredentials(name, password,
            {scryptParams});
        const b = await web.Identity.fromCredentials(name, password,
            {scryptParams});
        assert.equal(b.address, a.address);
        // The same keys; the bundles differ only in when they were made
        assert.ok(Buffer.from(Uint8Array.from(b.ikEc)).equals(a.ikEc));
        assert.ok(Buffer.from(Uint8Array.from(b.ikPq)).equals(a.ikPq));
    }
});

test('Each side verifies the other\'s signatures', async () => {
    const a = await desktop.Identity.fromCredentials('Alice Liddell',
        'ThisIsProbablyAGoodPassword', {scryptParams});
    const b = await web.Identity.fromCredentials('Bobby Tables',
        'ThisIsProbablyAGoodPassword', {scryptParams});
    const message = 'hello';
    // The web side signs, the desktop side checks; and the other way
    const webPublic = desktop.PublicIdentity.fromBundle(
        Buffer.from(Uint8Array.from(b.bundle)));
    assert.ok(webPublic.verify('test', Buffer.from(message),
        Buffer.from(Uint8Array.from(b.sign('test',
            web.Buffer.from(message))))));
    const desktopPublic = web.PublicIdentity.fromBundle(
        web.Buffer.from(Uint8Array.from(a.bundle)));
    assert.ok(desktopPublic.verify('test', web.Buffer.from(message),
        web.Buffer.from(Uint8Array.from(a.sign('test',
            Buffer.from(message))))));
    // And a changed message fails on both
    assert.ok(!webPublic.verify('test', Buffer.from('hellO'),
        Buffer.from(Uint8Array.from(b.sign('test',
            web.Buffer.from(message))))));
});

/**
 * Two carriers joined directly, passing plain bytes as a network would
 * @return {Array} [desktop side, web side]
 */
function joinedCarriers() {
    const sides = [Buffer, web.Buffer].map((BufferClass) => ({
        BufferClass, name: 'test', handler() {}, topic: null,
        onFrame(func) {
            this.handler = func;
        },
        async start(topic) {
            this.topic = Buffer.from(topic).toString('hex');
        },
        status() {
            return {name: 'test', ready: true};
        },
        async stop() {},
    }));
    const [a, b] = sides;
    for (const [from, to] of [[a, b], [b, a]]) {
        const deliver = (envelope) => setImmediate(() => to.handler(
            to.BufferClass.from(Uint8Array.from(envelope)), to.link));
        to.link = {via: 'test', broadcast: false, bind() {},
            reply: (envelope) => setImmediate(() => from.handler(
                from.BufferClass.from(Uint8Array.from(envelope)),
                from.link))};
        from.send = (topic, envelope) => {
            if (Buffer.from(topic).toString('hex') === to.topic) {
                deliver(envelope);
            }
        };
    }
    return sides;
}

/**
 * @param {function} check returns truthy when done
 * @param {string} what for the error
 */
async function waitFor(check, what) {
    const end = Date.now() + 30000;
    while (!check()) {
        if (Date.now() > end) {
            throw new Error('Timed out waiting for ' + what);
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
}

test('A desktop and a web Messenger handshake and chat', async (t) => {
    const [desktopCarrier, webCarrier] = joinedCarriers();
    const alice = new desktop.Messenger({identity: await desktop.Identity
        .fromCredentials('Alice Liddell', 'ThisIsProbablyAGoodPassword',
            {scryptParams}), carriers: [desktopCarrier], retryMs: 1000});
    const bob = new web.Messenger({identity: await web.Identity
        .fromCredentials('Bobby Tables', 'ThisIsProbablyAGoodPassword',
            {scryptParams}), carriers: [webCarrier], retryMs: 1000});
    const got = {alice: [], bob: []};
    alice.onMessage((m) => got.alice.push(m.body.text));
    bob.onMessage((m) => got.bob.push(m.body.text));
    await alice.start();
    await bob.start();
    t.after(() => Promise.all([alice.stop(), bob.stop()]));
    // Several turns, so the ratchet's ML-KEM steps run both ways
    for (let round = 0; round < 3; round++) {
        await alice.send(bob.identity.address, 'chat', {text: 'a' + round});
        await waitFor(() => got.bob.length === round + 1, 'alice → bob');
        await bob.send(alice.identity.address, 'chat', {text: 'b' + round});
        await waitFor(() => got.alice.length === round + 1, 'bob → alice');
    }
    await waitFor(() => alice.outbox.size === 0 && bob.outbox.size === 0,
        'the receipts');
    assert.deepEqual(got.bob, ['a0', 'a1', 'a2']);
    assert.deepEqual(got.alice, ['b0', 'b1', 'b2']);
});

test('A backup made on one side opens on the other', async () => {
    const tables = {Contacts: [{key: 'x', displayName: 'Ünïcödé 🐝'}],
        Chat: [{text: 'hello'.repeat(100)}]};
    const passphrase = 'ThisIsProbablyAGoodPassword';
    const alice = await desktop.Identity.fromCredentials('Alice Liddell',
        passphrase, {scryptParams});
    const fromDesktop = await desktop.backup.exportBackup({identity: alice,
        tables}, passphrase, {scryptParams});
    const onWeb = await web.backup.importBackup(
        web.Buffer.from(Uint8Array.from(fromDesktop)), passphrase);
    assert.equal(onWeb.identity.address, alice.address);
    assert.deepEqual(onWeb.tables, tables);
    const fromWeb = await web.backup.exportBackup({identity: onWeb.identity,
        tables}, passphrase, {scryptParams});
    const onDesktop = await desktop.backup.importBackup(
        Buffer.from(Uint8Array.from(fromWeb)), passphrase);
    assert.equal(onDesktop.identity.address, alice.address);
    assert.deepEqual(onDesktop.tables, tables);
});
