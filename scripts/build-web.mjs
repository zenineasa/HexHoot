/* Copyright (c) 2026 Zenin Easa Panthakkalakath */

// Build the web version into out/web, ready for GitHub Pages
// (docs/design/web-version.md):
//   index.html           the app's page, with the web bridge before the UI
//   modules/...          the UI, unchanged (ES modules, styles, images, fonts)
//   web/bridge.js        window.hexhoot and the WebRTC host (bundled)
//   web/core-worker.js   Core, Crypto and Protocol with web/shims (bundled)
//   web/sqlite3.wasm     SQLite, for storage in the browser
//
//     node scripts/build-web.mjs

import fs from 'node:fs';
import path from 'node:path';
import {createRequire} from 'node:module';
import * as esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, '..');
const out = path.join(root, 'out', 'web');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'),
    'utf8'));
const shim = (name) => path.join(root, 'web', 'shims', name);

// The UI's files: everything under modules/ that a page loads. CommonJS
// (.js) is Core, Crypto, Protocol and the desktop's main process.
const uiFile = /\.(mjs|css|json|svg|png|woff2|ttf)$/;
const desktopOnly = new Set(['modules/WebRtc/page.mjs',
    'modules/Main/index.html']);

/**
 * Copy the UI's files
 * @param {string} dir a folder under modules/
 */
function copyUi(dir) {
    for (const entry of fs.readdirSync(path.join(root, dir),
        {withFileTypes: true})) {
        const rel = path.posix.join(dir, entry.name);
        if (entry.isDirectory()) {
            copyUi(rel);
        } else if (uiFile.test(entry.name) && !desktopOnly.has(rel) &&
            entry.name !== 'dependencies.json') {
            fs.mkdirSync(path.join(out, dir), {recursive: true});
            fs.copyFileSync(path.join(root, rel), path.join(out, rel));
        }
    }
}

/** @return {string} the app's page, for the web */
function indexHtml() {
    let html = fs.readFileSync(path.join(root, 'modules', 'Main',
        'index.html'), 'utf8');
    // The page moves from modules/Main/ to the site's root
    html = html.replace('href="../ImagePack/', 'href="modules/ImagePack/')
        .replace('href="../Fonts/', 'href="modules/Fonts/')
        .replace('href="style.css"', 'href="modules/Main/style.css"')
        .replace('<script type="module" src="renderer.mjs"></script>',
            '<script type="module" src="web/bridge.js"></script>\n' +
            '        <script type="module" src="modules/Main/renderer.mjs">' +
            '</script>');
    // The page reaches trackers (wss:, or ws: on this computer in tests)
    // and starts Core in a worker
    html = html.replace('connect-src \'self\';', 'connect-src \'self\' ' +
        'wss: ws://127.0.0.1:* ws://localhost:*; worker-src \'self\';');
    html = html.replace('<meta charset', '<meta charset').replace(
        '<title>HexHoot</title>', '<meta name="viewport" ' +
        'content="width=device-width, initial-scale=1">\n' +
        '        <title>HexHoot</title>');
    for (const needle of ['web/bridge.js', 'modules/Main/renderer.mjs',
        'worker-src', 'modules/Main/style.css', 'viewport']) {
        if (!html.includes(needle)) {
            throw new Error('index.html changed; update build-web.mjs: ' +
                needle);
        }
    }
    return html;
}

/** Build everything */
export async function buildWeb() {
    fs.rmSync(out, {recursive: true, force: true});
    fs.mkdirSync(path.join(out, 'web'), {recursive: true});
    copyUi('modules');
    fs.writeFileSync(path.join(out, 'index.html'), indexHtml());
    // GitHub Pages: serve files as they are, without Jekyll
    fs.writeFileSync(path.join(out, '.nojekyll'), '');

    const common = {
        bundle: true,
        format: 'esm',
        platform: 'browser',
        target: ['chrome120', 'firefox128', 'safari17'],
        minify: true,
        sourcemap: true,
        legalComments: 'linked',
        logLevel: 'warning',
    };
    await esbuild.build({
        ...common,
        entryPoints: [path.join(root, 'web', 'bridge.mjs')],
        outfile: path.join(out, 'web', 'bridge.js'),
        define: {__HEXHOOT_VERSION__: JSON.stringify(pkg.version)},
    });
    await esbuild.build({
        ...common,
        entryPoints: [path.join(root, 'web', 'core-worker.mjs')],
        outfile: path.join(out, 'web', 'core-worker.js'),
        inject: [shim('globals.mjs')],
        alias: {
            'buffer': shim('buffer.mjs'),
            'buffer-package':
                path.dirname(require.resolve('buffer/package.json')),
            'node:crypto': shim('crypto.mjs'),
            'node:os': shim('os.mjs'),
            'node:zlib': shim('zlib.mjs'),
            'node:fs': shim('fs.mjs'),
            'node:path': shim('path.mjs'),
            'node:sqlite': shim('sqlite.mjs'),
        },
    });
    fs.copyFileSync(require.resolve('@sqlite.org/sqlite-wasm/sqlite3.wasm'),
        path.join(out, 'web', 'sqlite3.wasm'));
    console.log(`Built ${path.relative(root, out)} (version ${pkg.version})`);
    return out;
}

if (import.meta.filename === path.resolve(process.argv[1])) {
    await buildWeb();
}
