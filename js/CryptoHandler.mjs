/**
 * @file CryptoHandler.mjs
 * @description WebCrypto utilities for hashing, encryption, key handling and wrapping.
 * @license The MIT License (MIT) - [https://github.com/subversivo58/subversivo58.github.io/blob/master/LICENSE]
 * @copyright Copyright (c) 2010-2026 Lauro Moraes - [https://github.com/subversivo58]
 * @version 0.1.1 [development stage]
 */

const VALID_TAG_LENGTHS = [32, 64, 96, 104, 112, 120, 128];

const UTILS = {
    /**
     * Merges objects into the first argument.
     * @arguments {Object}(s) - objects to merge
     * @return {Object} - merged object
     */
    Extend(...args) {
        return Object.assign(...args);
    },
    /**
     * Checks whether a value is an ArrayBuffer or a typed array view.
     * @param {*} val
     * @return {boolean}
     */
    isArrayBuffer(val) {
        return val instanceof ArrayBuffer || ArrayBuffer.isView(val);
    },
    /**
     * Encodes a string as UTF-8 bytes.
     * @param {string} str
     * @return {Uint8Array}
     */
    String2ArrayBuffer(str) {
        return new TextEncoder().encode(str);
    },
    /**
     * Decodes UTF-8 bytes into a string.
     * @param {BufferSource} buffer
     * @return {string}
     */
    ArrayBuffer2String(buffer) {
        return new TextDecoder('utf-8').decode(buffer);
    },
    /**
     * Converts bytes to a hexadecimal string.
     * @param {ArrayBuffer|ArrayBufferView} buffer
     * @return {string}
     */
    Buffer2Hex(buffer) {
        const view = ArrayBuffer.isView(buffer) ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength) : new Uint8Array(buffer);
        let result = '';
        for (let i = 0; i < view.length; i++) {
            const value = view[i].toString(16);
            result += value.length === 1 ? '0' + value : value;
        }
        return result;
    },
    /**
     * Validates an AES-GCM tag length in bits.
     * @param {number} tagLength
     * @return {number}
     * @throws {RangeError} If the tag length is not allowed.
     */
    checkTagLength(tagLength) {
        if (!VALID_TAG_LENGTHS.includes(tagLength)) {
            throw new RangeError('tagLength must be one of ' + VALID_TAG_LENGTHS.join(', ') + ' bits.');
        }
        return tagLength;
    }
};

/**
 * CryptoHandler - WebCrypto API abstract essential functions
 * @see https://www.w3.org/TR/WebCryptoAPI/
 * @type {Object}
 */
const CryptoHandler = {
    /**
     * Derives a PBKDF2 base key from user passphrase material.
     * The base key is never exportable.
     * @param  {ArrayBuffer} passphraseKey - bytes of the user passphrase
     * @return {Promise<CryptoKey>}
     */
    pbkdf2Import(passphraseKey) {
        return crypto.subtle.importKey(
            'raw',
            passphraseKey,
            { name: 'PBKDF2' },
            false,
            ['deriveKey', 'deriveBits']
        );
    },
    /**
     * @deprecated Use `pbkdf2Import`. Kept as an alias for existing callers.
     */
    SRM(passphraseKey) {
        return this.pbkdf2Import(passphraseKey);
    },
    /**
     * Generates a random initialization vector.
     * @param  {Number} bits - size in bits, must be a multiple of 8 (default: 96, as recommended by NIST SP 800-38D)
     * @return {Uint8Array}
     */
    vector(bits = 96) {
        if (!Number.isInteger(bits) || bits <= 0 || bits % 8 !== 0) {
            throw new RangeError('bits must be a positive multiple of 8.');
        }
        return crypto.getRandomValues(new Uint8Array(bits / 8));
    },
    /**
     * SHA family digest
     * @param  {String} algo    - SHA-1, SHA-256, SHA-384 or SHA-512
     * @param  {BufferSource} buffer - data to digest
     * @return {Promise<ArrayBuffer>}
     */
    hash(algo, buffer) {
        return crypto.subtle.digest(algo, buffer);
    },
    generate: {
        /**
         * Generates an AES-GCM key.
         * @param  {Array} keyUsages
         * @param  {Boolean} extractable
         * @param  {Number} length - 128, 192 or 256 bits (default: 256)
         * @return {Promise<CryptoKey>}
         */
        aesgcm(keyUsages, extractable = false, length = 256) {
            return crypto.subtle.generateKey({ name: 'AES-GCM', length }, extractable, keyUsages);
        },
        /**
         * Generates an RSA-OAEP key pair.
         * @param  {Array} keyUsages
         * @param  {Boolean} extractable
         * @param  {Number} length - modulusLength in bits (default: 2048)
         * @param  {String} hash   - default: SHA-256
         * @return {Promise<CryptoKeyPair>}
         */
        rsaoaep(keyUsages, extractable = false, length = 2048, hash = 'SHA-256') {
            return crypto.subtle.generateKey(
                {
                    name: 'RSA-OAEP',
                    modulusLength: length,
                    publicExponent: new Uint8Array([0x01, 0x00, 0x01]),
                    hash: { name: hash }
                },
                extractable,
                keyUsages
            );
        },
        /**
         * Generates an ECDSA key pair.
         * @param  {Array} keyUsages - combination of 'sign' and 'verify'
         * @param  {Boolean} extractable
         * @param  {String} curve - P-256, P-384 or P-521 (default: P-256)
         * @return {Promise<CryptoKeyPair>}
         */
        ecdsa(keyUsages, extractable = false, curve = 'P-256') {
            return crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: curve }, extractable, keyUsages);
        },
        /**
         * Generates an HMAC key.
         * @param  {Array} keyUsages
         * @param  {Boolean} extractable
         * @param  {Number} length - default: 256
         * @param  {String} hash   - default: SHA-256
         * @return {Promise<CryptoKey>}
         */
        hmac(keyUsages, extractable = false, length = 256, hash = 'SHA-256') {
            return crypto.subtle.generateKey({ name: 'HMAC', hash: { name: hash }, length }, extractable, keyUsages);
        }
    },
    /**
     * Derives a key from a master key.
     * @param  {Object} algorithm          - derivation algorithm (e.g. ECDH with `public`, HKDF, PBKDF2)
     * @param  {CryptoKey} masterKey
     * @param  {Object} derivedKeyAlgorithm
     * @param  {Boolean} extractable
     * @param  {Array} keyUsages
     * @return {Promise<CryptoKey>}
     */
    derive(algorithm, masterKey, derivedKeyAlgorithm, extractable, keyUsages) {
        return crypto.subtle.deriveKey(algorithm, masterKey, derivedKeyAlgorithm, extractable, keyUsages);
    },
    encrypt: {
        /**
         * AES-GCM encryption.
         * @param  {Object} options
         * @param  {CryptoKey} options.key
         * @param  {BufferSource} options.iv             - unique per message, 12 bytes recommended
         * @param  {BufferSource} options.data           - plaintext
         * @param  {BufferSource} [options.additionalData] - optional authenticated data (omitted when not given)
         * @param  {Number} [options.tagLength=128]      - bits: 32, 64, 96, 104, 112, 120 or 128
         * @return {Promise<ArrayBuffer>}
         */
        aesgcm({ key, iv, data, additionalData, tagLength = 128 } = {}) {
            const algorithm = { name: 'AES-GCM', iv, tagLength: UTILS.checkTagLength(tagLength) };
            if (additionalData != null) algorithm.additionalData = additionalData;
            return crypto.subtle.encrypt(algorithm, key, data);
        },
        /**
         * RSA-OAEP encryption.
         * @param  {CryptoKey} publicKey
         * @param  {BufferSource} data
         * @param  {BufferSource|false} [label=false] - optional OAEP label
         * @return {Promise<ArrayBuffer>}
         */
        rsaoaep(publicKey, data, label = false) {
            const algorithm = { name: 'RSA-OAEP' };
            if (label && UTILS.isArrayBuffer(label)) algorithm.label = label;
            return crypto.subtle.encrypt(algorithm, publicKey, data);
        }
    },
    decrypt: {
        /**
         * AES-GCM decryption.
         * @param  {Object} options
         * @param  {CryptoKey} options.key
         * @param  {BufferSource} options.iv
         * @param  {BufferSource} options.data           - ciphertext (the value passed as `enc` is still accepted)
         * @param  {BufferSource} [options.additionalData]
         * @param  {Number} [options.tagLength=128]
         * @return {Promise<ArrayBuffer>}
         */
        aesgcm({ key, iv, data, enc, additionalData, tagLength = 128 } = {}) {
            const algorithm = { name: 'AES-GCM', iv, tagLength: UTILS.checkTagLength(tagLength) };
            if (additionalData != null) algorithm.additionalData = additionalData;
            return crypto.subtle.decrypt(algorithm, key, data ?? enc);
        },
        /**
         * RSA-OAEP decryption.
         * @param  {CryptoKey} privateKey
         * @param  {BufferSource} data
         * @param  {BufferSource|false} [label=false]
         * @return {Promise<ArrayBuffer>}
         */
        rsaoaep(privateKey, data, label = false) {
            const algorithm = { name: 'RSA-OAEP' };
            if (label && UTILS.isArrayBuffer(label)) algorithm.label = label;
            return crypto.subtle.decrypt(algorithm, privateKey, data);
        }
    },
    /**
     * Key wrapping.
     * @type {Object}
     */
    wrap: {
        /**
         * Wraps a key with AES-GCM.
         * @param  {CryptoKey} key             - key to wrap (must be extractable)
         * @param  {CryptoKey} wrappingKey     - AES-GCM key with the 'wrapKey' usage
         * @param  {BufferSource} iv
         * @param  {BufferSource} [additionalData]
         * @param  {Number} [tagLength=128]
         * @param  {String} [format='jwk']     - 'jwk', 'raw', 'spki' or 'pkcs8'
         * @return {Promise<ArrayBuffer>}
         */
        aesgcm(key, wrappingKey, iv, additionalData = null, tagLength = 128, format = 'jwk') {
            const algorithm = { name: 'AES-GCM', iv, tagLength: UTILS.checkTagLength(tagLength) };
            if (additionalData != null) algorithm.additionalData = additionalData;
            return crypto.subtle.wrapKey(format, key, wrappingKey, algorithm);
        },
        /**
         * Wraps a key with RSA-OAEP.
         * @param  {CryptoKey} key       - key to wrap (must be extractable)
         * @param  {CryptoKey} publicKey - RSA-OAEP public key with the 'wrapKey' usage
         * @param  {String} [format='pkcs8'] - 'pkcs8' for asymmetric private keys, 'raw' or 'jwk' for others
         * @return {Promise<ArrayBuffer>}
         */
        rsaoaep(key, publicKey, format = 'pkcs8') {
            return crypto.subtle.wrapKey(format, key, publicKey, { name: 'RSA-OAEP' });
        }
    },
    /**
     * Key unwrapping.
     * @type {Object}
     */
    unwrap: {
        /**
         * Unwraps a key wrapped with AES-GCM.
         * @param  {BufferSource} wrapped
         * @param  {CryptoKey} wrappingKey
         * @param  {BufferSource} iv
         * @param  {Object} unwrappedAlgorithm - algorithm of the resulting key (e.g. { name: 'ECDSA', namedCurve: 'P-256' })
         * @param  {Array} keyUsages
         * @param  {Boolean} [extractable=false]
         * @param  {BufferSource} [additionalData]
         * @param  {Number} [tagLength=128]
         * @param  {String} [format='jwk']
         * @return {Promise<CryptoKey>}
         */
        aesgcm(wrapped, wrappingKey, iv, unwrappedAlgorithm, keyUsages, extractable = false, additionalData = null, tagLength = 128, format = 'jwk') {
            const algorithm = { name: 'AES-GCM', iv, tagLength: UTILS.checkTagLength(tagLength) };
            if (additionalData != null) algorithm.additionalData = additionalData;
            return crypto.subtle.unwrapKey(format, wrapped, wrappingKey, algorithm, unwrappedAlgorithm, extractable, keyUsages);
        },
        /**
         * Unwraps a key wrapped with RSA-OAEP.
         * @param  {BufferSource} wrapped
         * @param  {CryptoKey} privateKey      - RSA-OAEP private key with the 'unwrapKey' usage
         * @param  {Object} unwrappedAlgorithm - algorithm of the resulting key
         * @param  {Array} keyUsages
         * @param  {Boolean} [extractable=false]
         * @param  {String} [format='pkcs8']
         * @return {Promise<CryptoKey>}
         */
        rsaoaep(wrapped, privateKey, unwrappedAlgorithm, keyUsages, extractable = false, format = 'pkcs8') {
            return crypto.subtle.unwrapKey(format, wrapped, privateKey, { name: 'RSA-OAEP' }, unwrappedAlgorithm, extractable, keyUsages);
        }
    },
    /**
     * ECDSA handler.
     * @type {Object}
     */
    ecdsa: {
        /**
         * Signs data with an ECDSA private key. Output is the raw r||s form used by JWT ES256 and Web Push.
         * @param  {CryptoKey} privateKey
         * @param  {BufferSource} data
         * @param  {String} [hash='SHA-256']
         * @return {Promise<ArrayBuffer>}
         */
        sign(privateKey, data, hash = 'SHA-256') {
            return crypto.subtle.sign({ name: 'ECDSA', hash: { name: hash } }, privateKey, data);
        },
        /**
         * Verifies an ECDSA signature.
         * @param  {CryptoKey} publicKey
         * @param  {BufferSource} signature
         * @param  {BufferSource} data
         * @param  {String} [hash='SHA-256']
         * @return {Promise<boolean>}
         */
        verify(publicKey, signature, data, hash = 'SHA-256') {
            return crypto.subtle.verify({ name: 'ECDSA', hash: { name: hash } }, publicKey, signature, data);
        }
    },
    /**
     * HMAC handler.
     * @type {Object}
     */
    hmac: {
        /**
         * @param  {CryptoKey} key
         * @param  {BufferSource} data
         * @return {Promise<ArrayBuffer>}
         */
        sign(key, data) {
            return crypto.subtle.sign({ name: 'HMAC' }, key, data);
        },
        /**
         * @param  {CryptoKey} key
         * @param  {BufferSource} signature
         * @param  {BufferSource} data
         * @return {Promise<boolean>}
         */
        verify(key, signature, data) {
            return crypto.subtle.verify({ name: 'HMAC' }, key, signature, data);
        }
    },
    /**
     * Exports a key. Only works for keys created as extractable.
     * @param  {CryptoKey} key
     * @param  {String} [format='jwk'] - 'jwk', 'raw', 'spki' or 'pkcs8'
     * @return {Promise<Object|ArrayBuffer>}
     */
    export(key, format = 'jwk') {
        return crypto.subtle.exportKey(format, key);
    },
    /**
     * Imports a key. Pass `extractable = false` to keep private keys non-exportable.
     * @param  {String|BufferSource|Object} keyData - JWK object for 'jwk', bytes for 'raw', 'spki' or 'pkcs8'
     * @param  {Object} algorithm   - e.g. { name: 'ECDSA', namedCurve: 'P-256' }
     * @param  {Boolean} extractable
     * @param  {Array} keyUsages
     * @param  {String} [format='jwk']
     * @return {Promise<CryptoKey>}
     */
    import(keyData, algorithm, extractable, keyUsages, format = 'jwk') {
        return crypto.subtle.importKey(format, keyData, algorithm, extractable, keyUsages);
    }
};

export default CryptoHandler;
