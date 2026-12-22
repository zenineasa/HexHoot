/* Copyright (c) 2026 Zenin Easa Panthakkalakath */

// The part of node:os that Core uses, for the web build.

/**
 * Total memory. Chromium says roughly (navigator.deviceMemory, at most 8);
 * other browsers do not, and then enough is assumed: scrypt needs 1 GiB.
 * @return {number} bytes
 */
function totalmem() {
    const gib = globalThis.navigator?.deviceMemory;
    return (typeof gib === 'number' && gib > 0 ? gib : 8) * 2 ** 30;
}

/** @return {Object} nothing: the web build does not watch interfaces */
function networkInterfaces() {
    return {};
}

export default {totalmem, networkInterfaces};
export {totalmem, networkInterfaces};
