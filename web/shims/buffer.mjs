/* Copyright (c) 2026 Zenin Easa Panthakkalakath */

// Buffer for the web build: the npm "buffer" package, plus the 'base64url'
// encoding that Node has and it lacks. The build points "buffer" here and
// "buffer-package" at the real package.

import {Buffer} from 'buffer-package';

/** @param {string} text base64url @return {string} base64 */
function toBase64(text) {
    const base64 = String(text).replace(/-/g, '+').replace(/_/g, '/');
    return base64 + '='.repeat((4 - base64.length % 4) % 4);
}

const from = Buffer.from;
Buffer.from = function(value, encodingOrOffset, length) {
    if (typeof value === 'string' && encodingOrOffset === 'base64url') {
        return from.call(Buffer, toBase64(value), 'base64');
    }
    return from.call(Buffer, value, encodingOrOffset, length);
};

const toString = Buffer.prototype.toString;
Buffer.prototype.toString = function(encoding, start, end) {
    if (encoding === 'base64url') {
        return toString.call(this, 'base64', start, end).replace(/\+/g, '-')
            .replace(/\//g, '_').replace(/=+$/, '');
    }
    return toString.apply(this, arguments);
};

const isEncoding = Buffer.isEncoding;
Buffer.isEncoding = (encoding) => encoding === 'base64url' ||
    isEncoding(encoding);

export {Buffer};
export default {Buffer};
