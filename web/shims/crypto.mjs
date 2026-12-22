/* Copyright (c) 2026 Zenin Easa Panthakkalakath */

// The part of node:crypto that modules/Crypto, Protocol and Core use, for the
// web build (docs/design/web-version.md, docs/decisions/adr-005). Browsers'
// WebCrypto is asynchronous and lacks ML-KEM, ML-DSA and scrypt, so this uses
// the audited @noble libraries, which are synchronous like Node's API. Byte
// compatibility with Electron's BoringSSL is tested in test/web.
//
// Key objects keep the raw keys: ML-DSA-87 and ML-KEM-1024 by their seed and
// public key, P-521 by its scalar and uncompressed point.

import {Buffer} from 'buffer';
import {sha256, sha512} from '@noble/hashes/sha2.js';
import {hmac} from '@noble/hashes/hmac.js';
import {hkdf} from '@noble/hashes/hkdf.js';
import {scryptAsync} from '@noble/hashes/scrypt.js';
import {p521} from '@noble/curves/nist.js';
import {gcm} from '@noble/ciphers/aes.js';
import {ml_dsa87} from '@noble/post-quantum/ml-dsa.js';
import {ml_kem1024} from '@noble/post-quantum/ml-kem.js';

const hashes = {sha512, sha256};
const pointBytes = 133; // 0x04 ‖ x ‖ y
const scalarBytes = 66;
const sizes = {
    'ml-dsa-87': {seed: 32, public: ml_dsa87.lengths.publicKey},
    'ml-kem-1024': {seed: 64, public: ml_kem1024.lengths.publicKey},
};

/**
 * @param {string} code Node's error code
 * @param {string} message the message
 * @return {Error} an error like Node's
 */
function fail(code, message) {
    const err = new Error(message);
    err.code = code;
    return err;
}

/** @param {*} data bytes or a string @return {Uint8Array} the bytes */
function bytes(data) {
    return typeof data === 'string' ? Buffer.from(data, 'utf8') :
        data instanceof Uint8Array ? data : Buffer.from(data);
}

/**
 * @param {string} name 'sha512' or 'sha256'
 * @return {function} the hash
 */
function hashFor(name) {
    const hash = hashes[String(name).toLowerCase()];
    if (!hash) {
        throw fail('ERR_CRYPTO_INVALID_DIGEST', 'Unsupported digest ' + name);
    }
    return hash;
}

/** @param {number} size bytes @return {Buffer} random bytes */
export function randomBytes(size) {
    const out = Buffer.alloc(size);
    // getRandomValues takes at most 64 KiB at a time
    for (let i = 0; i < size; i += 65536) {
        globalThis.crypto.getRandomValues(out.subarray(i, i + 65536));
    }
    return out;
}

/** A hash or HMAC in progress, like Node's Hash */
class Digest {
    /** @param {Object} state a noble hash or hmac instance */
    constructor(state) {
        this.state = state;
    }

    /** @param {*} data more input @return {Digest} this */
    update(data) {
        this.state.update(bytes(data));
        return this;
    }

    /** @param {string} [encoding] 'hex', 'base64' ... @return {*} digest */
    digest(encoding) {
        const out = Buffer.from(this.state.digest());
        return encoding ? out.toString(encoding) : out;
    }
}

/** @param {string} name the hash @return {Digest} a hash */
export function createHash(name) {
    return new Digest(hashFor(name).create());
}

/**
 * @param {string} name the hash
 * @param {*} key the key
 * @return {Digest} an HMAC
 */
export function createHmac(name, key) {
    return new Digest(hmac.create(hashFor(name), bytes(key)));
}

/**
 * @param {Uint8Array} a bytes
 * @param {Uint8Array} b as many bytes
 * @return {boolean} whether they are equal, in constant time
 */
export function timingSafeEqual(a, b) {
    if (a.length !== b.length) {
        throw fail('ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH',
            'Input buffers must have the same byte length');
    }
    let diff = 0;
    for (let i = 0; i < a.length; i++) {
        diff |= a[i] ^ b[i];
    }
    return diff === 0;
}

/**
 * @param {string} name the hash
 * @param {*} ikm input key material
 * @param {*} salt salt
 * @param {*} info context
 * @param {number} length output bytes
 * @return {ArrayBuffer} the key, as Node returns it
 */
export function hkdfSync(name, ikm, salt, info, length) {
    const out = hkdf(hashFor(name), bytes(ikm), bytes(salt), bytes(info),
        length);
    return out.buffer.slice(out.byteOffset, out.byteOffset + out.length);
}

/**
 * scrypt, with Node's callback API. Runs off the page (the web build runs
 * Core in a worker), yielding now and then.
 * @param {*} password the password
 * @param {*} salt the salt
 * @param {number} keylen output bytes
 * @param {Object} options {N, r, p}
 * @param {function} callback (err, key)
 */
export function scrypt(password, salt, keylen, options, callback) {
    scryptAsync(bytes(password), bytes(salt), {N: options.N, r: options.r,
        p: options.p, dkLen: keylen, maxmem: 2 ** 32})
        .then((key) => callback(null, Buffer.from(key)), callback);
}

/** AES-256-GCM in Node's streaming shape; the work happens in final() */
class Gcm {
    /**
     * @param {boolean} encrypting which way
     * @param {Uint8Array} key 32 bytes
     * @param {Uint8Array} nonce 12 bytes
     */
    constructor(encrypting, key, nonce) {
        if (key.length !== 32 || nonce.length !== 12) {
            throw fail('ERR_CRYPTO_INVALID_KEYLEN', 'Invalid key or nonce');
        }
        this.encrypting = encrypting;
        this.key = Uint8Array.from(key);
        this.nonce = Uint8Array.from(nonce);
        this.chunks = [];
        this.aad = undefined;
        this.tag = null;
    }

    /** @param {*} aad associated data @return {Gcm} this */
    setAAD(aad) {
        this.aad = Uint8Array.from(bytes(aad));
        return this;
    }

    /** @param {*} data input @return {Buffer} nothing yet */
    update(data) {
        this.chunks.push(Uint8Array.from(bytes(data)));
        return Buffer.alloc(0);
    }

    /** @param {Uint8Array} tag 16 bytes, before final() when decrypting */
    setAuthTag(tag) {
        this.tag = Uint8Array.from(tag);
        return this;
    }

    /** @return {Buffer} the output; throws if the tag does not match */
    final() {
        const input = Buffer.concat(this.chunks);
        const cipher = gcm(this.key, this.nonce, this.aad);
        if (this.encrypting) {
            const sealed = cipher.encrypt(input);
            this.tag = sealed.subarray(sealed.length - 16);
            return Buffer.from(sealed.subarray(0, sealed.length - 16));
        }
        if (!this.tag) {
            throw fail('ERR_CRYPTO_INVALID_STATE', 'No auth tag');
        }
        try {
            return Buffer.from(cipher.decrypt(Buffer.concat([input,
                this.tag])));
        } catch (err) {
            throw new Error('Unsupported state or unable to authenticate data');
        }
    }

    /** @return {Buffer} the tag, after final() */
    getAuthTag() {
        return Buffer.from(this.tag);
    }
}

/**
 * @param {string} algorithm 'aes-256-gcm'
 * @param {Uint8Array} key the key
 * @param {Uint8Array} nonce the nonce
 * @return {Gcm} a cipher
 */
export function createCipheriv(algorithm, key, nonce) {
    if (algorithm !== 'aes-256-gcm') {
        throw fail('ERR_CRYPTO_UNKNOWN_CIPHER', 'Unsupported ' + algorithm);
    }
    return new Gcm(true, key, nonce);
}

/**
 * @param {string} algorithm 'aes-256-gcm'
 * @param {Uint8Array} key the key
 * @param {Uint8Array} nonce the nonce
 * @return {Gcm} a decipher
 */
export function createDecipheriv(algorithm, key, nonce) {
    if (algorithm !== 'aes-256-gcm') {
        throw fail('ERR_CRYPTO_UNKNOWN_CIPHER', 'Unsupported ' + algorithm);
    }
    return new Gcm(false, key, nonce);
}

// ---- P-521 ECDH ---------------------------------------------------------

/** Node's ECDH class, for secp521r1 */
class Ecdh {
    /** Make a new random key pair */
    generateKeys() {
        this.setPrivateKey(p521.utils.randomSecretKey());
        return this.getPublicKey();
    }

    /** @param {Uint8Array} key the scalar, big-endian */
    setPrivateKey(key) {
        const d = Buffer.alloc(scalarBytes);
        Buffer.from(key).copy(d, scalarBytes - key.length);
        if (!p521.utils.isValidSecretKey(d)) {
            throw fail('ERR_CRYPTO_INVALID_KEYTYPE', 'Invalid private key');
        }
        this.d = d;
        this.point = Buffer.from(p521.getPublicKey(d, false));
    }

    /** @return {Buffer} the scalar, 66 bytes */
    getPrivateKey() {
        return Buffer.from(this.d);
    }

    /** @return {Buffer} the uncompressed point, 133 bytes */
    getPublicKey() {
        return Buffer.from(this.point);
    }

    /**
     * @param {Uint8Array} point their uncompressed point
     * @return {Buffer} the x coordinate of the shared point, 66 bytes
     */
    computeSecret(point) {
        try {
            return Buffer.from(p521.getSharedSecret(this.d,
                Uint8Array.from(point), true).subarray(1));
        } catch (err) {
            throw fail('ERR_CRYPTO_ECDH_INVALID_PUBLIC_KEY',
                'Public key is not valid for specified curve');
        }
    }
}

/** @param {string} curve 'secp521r1' @return {Ecdh} an ECDH */
export function createECDH(curve) {
    if (curve !== 'secp521r1') {
        throw fail('ERR_CRYPTO_INVALID_CURVE', 'Unsupported curve ' + curve);
    }
    return new Ecdh();
}

// ---- Key objects ----------------------------------------------------------

/** Node's KeyObject, for the key types HexHoot uses */
class KeyObject {
    /**
     * @param {string} type 'public' or 'private'
     * @param {string} asymmetricKeyType 'ec', 'ml-dsa-87' or 'ml-kem-1024'
     * @param {Object} fields the raw keys
     */
    constructor(type, asymmetricKeyType, fields) {
        this.type = type;
        this.asymmetricKeyType = asymmetricKeyType;
        Object.assign(this, fields);
    }

    /**
     * @param {Object} options {format: 'raw-public' or 'raw-seed'}
     * @return {Buffer} the key
     */
    export(options) {
        if (options?.format === 'raw-public' && this.publicKey) {
            return Buffer.from(this.publicKey);
        }
        if (options?.format === 'raw-seed' && this.seed) {
            return Buffer.from(this.seed);
        }
        throw fail('ERR_INVALID_ARG_VALUE', 'Unsupported export format');
    }
}

/**
 * A post-quantum private key from its seed
 * @param {string} type 'ml-dsa-87' or 'ml-kem-1024'
 * @param {Uint8Array} seed the seed
 * @return {KeyObject} the key
 */
function pqPrivate(type, seed) {
    if (!sizes[type] || seed.length !== sizes[type].seed) {
        throw fail('ERR_INVALID_ARG_VALUE', 'Invalid ' + type + ' seed');
    }
    const scheme = type === 'ml-dsa-87' ? ml_dsa87 : ml_kem1024;
    const keys = scheme.keygen(Uint8Array.from(seed));
    return new KeyObject('private', type, {seed: Uint8Array.from(seed),
        secretKey: keys.secretKey, publicKey: keys.publicKey});
}

/**
 * A P-521 key from a JWK
 * @param {Object} jwk {kty: 'EC', crv: 'P-521', x, y[, d]}
 * @param {boolean} isPrivate whether d is used
 * @return {KeyObject} the key
 */
function ecFromJwk(jwk, isPrivate) {
    if (jwk?.kty !== 'EC' || jwk.crv !== 'P-521') {
        throw fail('ERR_CRYPTO_INVALID_JWK', 'Unsupported JWK');
    }
    const point = Buffer.concat([Buffer.from([4]),
        Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]);
    if (point.length !== pointBytes) {
        throw fail('ERR_CRYPTO_INVALID_JWK', 'Invalid P-521 point');
    }
    try {
        p521.Point.fromBytes(point).assertValidity();
    } catch (err) {
        throw fail('ERR_CRYPTO_INVALID_JWK', 'Invalid P-521 point');
    }
    if (!isPrivate) {
        return new KeyObject('public', 'ec', {point});
    }
    const ecdh = createECDH('secp521r1');
    ecdh.setPrivateKey(Buffer.from(jwk.d, 'base64url'));
    if (!ecdh.getPublicKey().equals(point)) {
        throw fail('ERR_CRYPTO_INVALID_JWK', 'The key pair does not match');
    }
    return new KeyObject('private', 'ec', {point, d: ecdh.getPrivateKey()});
}

/**
 * @param {Object} options {format: 'raw-seed', key, asymmetricKeyType} or
 * {format: 'jwk', key}
 * @return {KeyObject} the private key
 */
export function createPrivateKey(options) {
    if (options?.format === 'jwk') {
        return ecFromJwk(options.key, true);
    }
    if (options?.format === 'raw-seed') {
        return pqPrivate(options.asymmetricKeyType, options.key);
    }
    throw fail('ERR_INVALID_ARG_VALUE', 'Unsupported key format');
}

/**
 * @param {*} options a private KeyObject, {format: 'raw-public', key,
 * asymmetricKeyType} or {format: 'jwk', key}
 * @return {KeyObject} the public key
 */
export function createPublicKey(options) {
    if (options instanceof KeyObject) {
        const {asymmetricKeyType: type, point, publicKey} = options;
        return new KeyObject('public', type, type === 'ec' ? {point} :
            {publicKey});
    }
    if (options?.format === 'jwk') {
        return ecFromJwk(options.key, false);
    }
    if (options?.format === 'raw-public') {
        const type = options.asymmetricKeyType;
        if (!sizes[type] || options.key.length !== sizes[type].public) {
            throw fail('ERR_INVALID_ARG_VALUE', 'Invalid ' + type + ' key');
        }
        return new KeyObject('public', type,
            {publicKey: Uint8Array.from(options.key)});
    }
    throw fail('ERR_INVALID_ARG_VALUE', 'Unsupported key format');
}

/**
 * @param {string} type 'ml-kem-1024'
 * @return {Object} {publicKey, privateKey}
 */
export function generateKeyPairSync(type) {
    if (type !== 'ml-kem-1024') {
        throw fail('ERR_INVALID_ARG_VALUE', 'Unsupported key type ' + type);
    }
    const privateKey = pqPrivate(type, randomBytes(64));
    return {privateKey, publicKey: createPublicKey(privateKey)};
}

/**
 * @param {*} key a KeyObject, or {key, dsaEncoding}
 * @return {KeyObject} the key object
 */
function keyOf(key) {
    const object = key instanceof KeyObject ? key : key?.key;
    if (!(object instanceof KeyObject)) {
        throw fail('ERR_INVALID_ARG_TYPE', 'A key object is needed');
    }
    if (!(key instanceof KeyObject) && object.asymmetricKeyType === 'ec' &&
        key.dsaEncoding !== 'ieee-p1363') {
        throw fail('ERR_INVALID_ARG_VALUE', 'Only ieee-p1363 is supported');
    }
    return object;
}

/**
 * ECDSA P-521 with SHA-512 (IEEE P1363), or ML-DSA-87 (algorithm null)
 * @param {string|null} algorithm 'sha512', or null for ML-DSA
 * @param {Uint8Array} data the message
 * @param {*} key the private key
 * @return {Buffer} the signature
 */
export function sign(algorithm, data, key) {
    const object = keyOf(key);
    if (object.type !== 'private') {
        throw fail('ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE', 'Need a private key');
    }
    if (object.asymmetricKeyType === 'ml-dsa-87' && algorithm == null) {
        return Buffer.from(ml_dsa87.sign(bytes(data), object.secretKey));
    }
    if (object.asymmetricKeyType === 'ec') {
        return Buffer.from(p521.sign(hashFor(algorithm)(bytes(data)),
            object.d, {prehash: false, format: 'compact'}));
    }
    throw fail('ERR_INVALID_ARG_VALUE', 'Unsupported signature');
}

/**
 * @param {string|null} algorithm 'sha512', or null for ML-DSA
 * @param {Uint8Array} data the message
 * @param {*} key the public key
 * @param {Uint8Array} signature the signature
 * @return {boolean} whether it is valid
 */
export function verify(algorithm, data, key, signature) {
    const object = keyOf(key);
    try {
        if (object.asymmetricKeyType === 'ml-dsa-87' && algorithm == null) {
            return ml_dsa87.verify(Uint8Array.from(signature), bytes(data),
                object.publicKey);
        }
        if (object.asymmetricKeyType === 'ec') {
            // BoringSSL accepts high-S signatures, so noble must too
            return p521.verify(Uint8Array.from(signature),
                hashFor(algorithm)(bytes(data)), object.point,
                {prehash: false, lowS: false, format: 'compact'});
        }
    } catch (err) {
        return false;
    }
    throw fail('ERR_INVALID_ARG_VALUE', 'Unsupported signature');
}

/**
 * @param {KeyObject} key an ML-KEM-1024 public key
 * @return {Object} {sharedKey, ciphertext}
 */
export function encapsulate(key) {
    if (key?.asymmetricKeyType !== 'ml-kem-1024') {
        throw fail('ERR_INVALID_ARG_VALUE', 'Need an ML-KEM key');
    }
    const {cipherText, sharedSecret} = ml_kem1024.encapsulate(key.publicKey);
    return {sharedKey: Buffer.from(sharedSecret),
        ciphertext: Buffer.from(cipherText)};
}

/**
 * @param {KeyObject} key an ML-KEM-1024 private key
 * @param {Uint8Array} ciphertext the ciphertext
 * @return {Buffer} the shared key
 */
export function decapsulate(key, ciphertext) {
    if (key?.asymmetricKeyType !== 'ml-kem-1024' || !key.secretKey) {
        throw fail('ERR_INVALID_ARG_VALUE', 'Need an ML-KEM private key');
    }
    if (ciphertext.length !== ml_kem1024.lengths.cipherText) {
        throw fail('ERR_INVALID_ARG_VALUE', 'Invalid ciphertext');
    }
    return Buffer.from(ml_kem1024.decapsulate(Uint8Array.from(ciphertext),
        key.secretKey));
}

export default {
    randomBytes, createHash, createHmac, timingSafeEqual, hkdfSync, scrypt,
    createCipheriv, createDecipheriv, createECDH, createPrivateKey,
    createPublicKey, generateKeyPairSync, sign, verify, encapsulate,
    decapsulate,
};
