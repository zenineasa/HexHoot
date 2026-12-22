/* Copyright (c) 2026 Zenin Easa Panthakkalakath */

// The part of node:fs that the keyring uses for keyring.json
// (Crypto/Keyring.js), for the web build: the files are rows of a small
// SQLite database in the same OPFS pool, so writes are synchronous and
// durable like the desktop's.

import {Buffer} from 'buffer';
import {DatabaseSync} from './sqlite.mjs';

let db = null;

/** @return {DatabaseSync} the files database, opened once */
function files() {
    if (!db) {
        db = new DatabaseSync('/hexhoot-files.sqlite3');
        db.exec('CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, ' +
            'data BLOB NOT NULL)');
    }
    return db;
}

/** @param {string} file a path @return {boolean} whether it exists */
export function existsSync(file) {
    return Boolean(files().prepare('SELECT 1 AS found FROM files WHERE ' +
        'path = ?').get(String(file)));
}

/**
 * @param {string} file a path
 * @param {*} [options] an encoding, or {encoding}
 * @return {*} the contents
 */
export function readFileSync(file, options) {
    const row = files().prepare('SELECT data FROM files WHERE path = ?')
        .get(String(file));
    if (!row) {
        const err = new Error(`ENOENT: no such file: ${file}`);
        err.code = 'ENOENT';
        throw err;
    }
    const encoding = typeof options === 'string' ? options :
        options?.encoding;
    return encoding ? row.data.toString(encoding) : row.data;
}

/**
 * @param {string} file a path
 * @param {*} data a string or bytes
 */
export function writeFileSync(file, data) {
    files().prepare('INSERT OR REPLACE INTO files (path, data) ' +
        'VALUES (?, ?)').run(String(file), Buffer.from(data));
}

/**
 * Replace a file by another, as one statement
 * @param {string} from the file to move
 * @param {string} to where
 */
export function renameSync(from, to) {
    const database = files();
    database.prepare('DELETE FROM files WHERE path = ?').run(String(to));
    database.prepare('UPDATE files SET path = ? WHERE path = ?')
        .run(String(to), String(from));
}

/** @param {string} file a path to delete, if it exists */
export function rmSync(file) {
    files().prepare('DELETE FROM files WHERE path = ?').run(String(file));
}

export default {existsSync, readFileSync, writeFileSync, renameSync, rmSync};
