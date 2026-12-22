/* Copyright (c) 2026 Zenin Easa Panthakkalakath */

// Raw deflate for backups (Crypto/backup.js), for the web build. fflate's
// deflateSync and inflateSync are raw DEFLATE, like Node's *RawSync.

import {Buffer} from 'buffer';
import {deflateSync, inflateSync} from 'fflate';

/** @param {Uint8Array} data input @return {Buffer} compressed */
export function deflateRawSync(data) {
    return Buffer.from(deflateSync(Uint8Array.from(data)));
}

/** @param {Uint8Array} data compressed @return {Buffer} the input */
export function inflateRawSync(data) {
    return Buffer.from(inflateSync(Uint8Array.from(data)));
}

export default {deflateRawSync, inflateRawSync};
