/* Copyright (c) 2026 Zenin Easa Panthakkalakath */

// node:sqlite's DatabaseSync over SQLite's own WASM build, for the web build.
// The database lives in the origin private file system (OPFS) through the
// "SAH pool" VFS, which works without cross-origin isolation (GitHub Pages
// cannot send those headers) and writes synchronously and durably. That
// matters: ratchet state must be stored before what it encrypted is sent
// (docs/design/wire-protocol-v2.md). The pool is installed by the worker
// (web/core-worker.mjs) before Core starts; only one tab can hold it.

import {Buffer} from 'buffer';

let pool = null;

/** @param {Object} sahPool from installOpfsSAHPoolVfs() */
export function useSqlitePool(sahPool) {
    pool = sahPool;
}

/** @param {Object} row a result row @return {Object} blobs as Buffers */
function buffers(row) {
    if (!row) {
        return undefined;
    }
    for (const [key, value] of Object.entries(row)) {
        if (value instanceof Uint8Array) {
            row[key] = Buffer.from(value);
        }
    }
    return row;
}

export class DatabaseSync {
    /** @param {string} file a name in the pool */
    constructor(file) {
        if (!pool) {
            throw new Error('Storage is not ready');
        }
        this.db = new pool.OpfsSAHPoolDb(file);
    }

    /** @param {string} sql statements */
    exec(sql) {
        // The SAH pool keeps its own journal; WAL needs shared memory
        if (/^\s*PRAGMA\s+journal_mode/i.test(sql)) {
            return;
        }
        this.db.exec(sql);
    }

    /**
     * @param {string} sql one statement with ? parameters
     * @return {Object} {run, get, all}, as node:sqlite's StatementSync
     */
    prepare(sql) {
        const db = this.db;
        return {
            run: (...bind) => {
                db.exec({sql, bind});
                return {changes: db.changes()};
            },
            get: (...bind) => buffers(db.selectObject(sql, bind)),
            all: (...bind) => db.selectObjects(sql, bind).map(buffers),
        };
    }

    /** Close the database */
    close() {
        this.db.close();
    }
}

export default {DatabaseSync};
