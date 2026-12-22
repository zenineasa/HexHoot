/* Copyright (c) 2026 Zenin Easa Panthakkalakath */

// The web version (docs/design/web-version.md) against the desktop app: the
// web build is served from 127.0.0.1 and opened in a browser through
// Playwright (test/web/playwright.mjs) in each engine: Chromium, Firefox and
// WebKit, Safari's, except on Windows (HEXHOOT_WEB_BROWSER=webkit runs only
// that one). It talks to desktop apps over WebRTC, found through a local
// WebTorrent tracker, with a local STUN server. One network: the same
// friend requests, chats and receipts across both.

import {describe} from 'node:test';
import assert from 'node:assert/strict';
import {useNetwork, befriend} from './orchestrator.mjs';

// WebKit's Windows build has no WebRTC (and there is no Safari for Windows)
const browsers = process.env.HEXHOOT_WEB_BROWSER ?
    [process.env.HEXHOOT_WEB_BROWSER] : process.platform === 'win32' ?
        ['chromium', 'firefox'] : ['chromium', 'firefox', 'webkit'];

for (const browser of browsers) {
    describe(`A desktop user and a web user over WebRTC, in ${browser}`, () => {
        const network = useNetwork({transport: 'webrtc', web: ['bob'], browser,
            peers: ['alice', 'bob']});

        network.test('The web user signs in and they become friends',
            async ({alice, bob}) => {
                await alice.login('Alice Liddell');
                await bob.login('Bobby Tables');
                await Promise.all([alice.waitForTransports(),
                    bob.waitForTransports()]);
                await befriend(alice, bob, 'Alice Liddell', 'Bobby Tables');
            });

        network.test('They chat both ways', async ({alice, bob}) => {
            await alice.openChat(bob.key);
            await bob.openChat(alice.key);
            for (let i = 0; i < 10; i++) {
                await alice.send(`from the desktop ${i}`);
                await bob.send(`from the web ${i}`);
            }
            await bob.waitForMessage('from the desktop 9', 60000);
            await alice.waitForMessage('from the web 9', 60000);
            for (const app of [alice, bob]) {
                await app.waitFor(`document.querySelectorAll(
                '#chainBody .msg').length === 20`, 60000);
            }
        });

        network.test('The browser closes; on return it is signed in and gets ' +
        'what was sent meanwhile', async ({alice, bob}) => {
            await bob.restart(async () => {
                await alice.send('while you were away');
            });
            // The browser's key (web/shims/sealer.mjs) signs bob in
            await bob.waitFor(`document.getElementById('hive')`, 30000);
            assert.equal(await bob.core('getMyAddress'), bob.key);
            await bob.waitForTransports();
            await bob.openChat(alice.key);
            await bob.waitForMessage('while you were away', 60000);
            // Everything alice sent is marked delivered (bob's receipts)
            await alice.waitFor(`window.hexhoot.core.call('getAllMessages',
            [${JSON.stringify(bob.key)}]).then((all) => all.filter((m) =>
                m.message.delivered !== undefined).every((m) =>
                m.message.delivered))`, 60000);
            const sent = (await alice.core('getAllMessages', bob.key))
                .filter((m) => m.message.delivered !== undefined);
            assert.ok(sent.length >= 11, 'alice\'s messages carry a mark');
        });

        network.test('No errors were logged', ({alice, bob}) => {
            assert.deepEqual(alice.errors, []);
            assert.deepEqual(bob.errors, []);
            assert.deepEqual([...alice.dialogs, ...bob.dialogs], []);
        });
    });

    describe(`Two web users over WebRTC, in ${browser}`, () => {
        const network = useNetwork({transport: 'webrtc', web: ['carol', 'dave'],
            browser, peers: ['carol', 'dave']});

        network.test('They become friends and chat', async ({carol, dave}) => {
            await carol.login('Carol Singer');
            await dave.login('Dave Webber');
            await Promise.all([carol.waitForTransports(),
                dave.waitForTransports()]);
            await befriend(carol, dave, 'Carol Singer', 'Dave Webber');
            await carol.openChat(dave.key);
            await dave.openChat(carol.key);
            await carol.send('hello from one tab');
            await dave.waitForMessage('hello from one tab', 60000);
            await dave.send('and from another');
            await carol.waitForMessage('and from another', 60000);
            assert.deepEqual([...carol.errors, ...dave.errors], []);
        });
    });
}
