/* Copyright (c) 2026 Zenin Easa Panthakkalakath */

// A static file server on 127.0.0.1 for the web build (out/web), like
// GitHub Pages: files as they are, with their types, and no special headers.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const types = {
    '.html': 'text/html', '.js': 'text/javascript',
    '.mjs': 'text/javascript', '.css': 'text/css',
    '.json': 'application/json', '.wasm': 'application/wasm',
    '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2',
    '.ttf': 'font/ttf', '.map': 'application/json', '.txt': 'text/plain',
};

/**
 * Serve a folder
 * @param {string} dir the folder
 * @return {Promise<Object>} {url, close()}
 */
export async function serve(dir) {
    const root = path.resolve(dir);
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://localhost');
        let file = path.join(root, decodeURIComponent(url.pathname));
        if (file.endsWith(path.sep)) {
            file = path.join(file, 'index.html');
        }
        if (!file.startsWith(root + path.sep) || !fs.existsSync(file) ||
            !fs.statSync(file).isFile()) {
            res.writeHead(404).end('Not found');
            return;
        }
        res.writeHead(200, {'Content-Type': types[path.extname(file)] ||
            'application/octet-stream'});
        fs.createReadStream(file).pipe(res);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return {
        url: `http://127.0.0.1:${server.address().port}/`,
        close: () => new Promise((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
        }),
    };
}
