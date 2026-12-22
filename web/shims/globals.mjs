/* Copyright (c) 2026 Zenin Easa Panthakkalakath */

// Node globals that Core's code uses, for the web build: esbuild puts these
// in place of the free names Buffer and process.

import {Buffer} from 'buffer';
import os from './os.mjs';

export {Buffer};

export const process = {
    pid: 1,
    platform: 'browser',
    env: {},
    versions: {},
    // Used to warn that scrypt may be slow (Crypto/primitives.js)
    availableMemory: () => os.totalmem(),
};
