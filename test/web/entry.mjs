/* Copyright (c) 2026 Zenin Easa Panthakkalakath */

// What test/web/compat.test.mjs needs from the protocol code, bundled the
// way the web build bundles it (web/shims in place of node:crypto, node:zlib
// and Buffer), so the browser's crypto can be tested against Electron's.

export {Buffer} from 'buffer';
export {Identity, PublicIdentity} from
    '../../modules/Crypto/Identity.js';
export {Messenger} from '../../modules/Protocol/Messenger.js';
export {default as backup} from '../../modules/Crypto/backup.js';
