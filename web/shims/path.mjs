/* Copyright (c) 2026 Zenin Easa Panthakkalakath */

// The part of node:path that Core uses, for the web build. Paths here are
// names in the browser's storage (fs.mjs), always with '/'.

/** @param {...string} parts path parts @return {string} joined */
export function join(...parts) {
    return parts.filter(Boolean).join('/').replace(/\/+/g, '/');
}

/** @param {string} file a path @return {string} its folder */
export function dirname(file) {
    const i = file.lastIndexOf('/');
    return i > 0 ? file.slice(0, i) : i === 0 ? '/' : '.';
}

/** @param {string} file a path @return {string} its last part */
export function basename(file) {
    return file.slice(file.lastIndexOf('/') + 1);
}

export default {join, dirname, basename};
