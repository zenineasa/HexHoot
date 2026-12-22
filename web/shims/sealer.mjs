/* Copyright (c) 2026 Zenin Easa Panthakkalakath */

// The browser's stand-in for the OS keyring (Main/sealer.js): an AES-GCM key
// that WebCrypto creates as non-extractable and IndexedDB keeps. Scripts of
// this site can use it but never read it out. It is weaker than a keychain:
// the browser stores it in its profile, which anyone with the unlocked
// computer or phone can copy (docs/design/web-version.md).

const dbName = 'hexhoot-keyring';

/** @return {Promise<IDBDatabase>} the database */
function openDb() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(dbName, 1);
        request.onupgradeneeded = () => request.result
            .createObjectStore('keys');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

/**
 * @param {string} mode 'readonly' or 'readwrite'
 * @param {function} func (store) => request
 * @return {Promise<*>} the request's result
 */
async function withStore(mode, func) {
    const db = await openDb();
    try {
        return await new Promise((resolve, reject) => {
            const request = func(db.transaction('keys', mode)
                .objectStore('keys'));
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
    } finally {
        db.close();
    }
}

let keyPromise = null;

/** @return {Promise<CryptoKey>} the sealing key, made once */
function sealingKey() {
    keyPromise ||= (async () => {
        const saved = await withStore('readonly', (s) => s.get('seal'));
        if (saved) {
            return saved;
        }
        const key = await crypto.subtle.generateKey({name: 'AES-GCM',
            length: 256}, false, ['encrypt', 'decrypt']);
        await withStore('readwrite', (s) => s.put(key, 'seal'));
        return key;
    })();
    return keyPromise;
}

export default {
    async status() {
        const available = Boolean(globalThis.indexedDB && crypto.subtle);
        return {available, backend: 'browser', strong: available};
    },
    async seal(text) {
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const sealed = new Uint8Array(await crypto.subtle.encrypt(
            {name: 'AES-GCM', iv}, await sealingKey(),
            new TextEncoder().encode(text)));
        const out = new Uint8Array(12 + sealed.length);
        out.set(iv);
        out.set(sealed, 12);
        return out;
    },
    async unseal(sealed) {
        const bytes = Uint8Array.from(sealed);
        return new TextDecoder().decode(await crypto.subtle.decrypt(
            {name: 'AES-GCM', iv: bytes.subarray(0, 12)}, await sealingKey(),
            bytes.subarray(12)));
    },
};
