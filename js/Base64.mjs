/**
 * @file Base64.mjs
 * @description Utilities for Base64, Base64URL and PEM conversions.
 * @license The MIT License (MIT) - [https://github.com/subversivo58/subversivo58.github.io/blob/master/LICENSE]
 * @copyright Copyright (c) 2010-2026 Lauro Moraes - [https://github.com/subversivo58]
 * @version 0.1.0 [development stage]
 */

const CHUNK_SIZE = 0x8000;

/**
 * Encodes bytes or an ArrayBuffer as standard Base64.
 * @param {Uint8Array|ArrayBuffer|ArrayLike<number>} data
 * @return {string}
 */
export function bytesToBase64(data) {
    const bytes = data instanceof Uint8Array
        ? data
        : new Uint8Array(data);

    let binary = "";

    for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
        binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK_SIZE));
    }

    return btoa(binary);
}

/**
 * Encodes bytes or an ArrayBuffer as Base64URL without padding.
 * @param {Uint8Array|ArrayBuffer|ArrayLike<number>} data
 * @return {string}
 */
export function bytesToBase64Url(data) {
    return bytesToBase64(data)
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/g, "");
}

/**
 * Converts a Base64URL string into padded standard Base64.
 * @param {string} value
 * @return {string}
 */
export function base64UrlToBase64(value) {
    const base64 = String(value ?? "")
        .replace(/-/g, "+")
        .replace(/_/g, "/");

    return base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
}

/**
 * Decodes a Base64URL string into bytes.
 * @param {string} value
 * @return {Uint8Array}
 */
export function base64UrlToBytes(value) {
    const binary = atob(base64UrlToBase64(value));
    const bytes = new Uint8Array(binary.length);

    for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
    }

    return bytes;
}

/**
 * Formats a Base64URL-encoded key as a PEM block.
 * @param {string} value - Base64URL-encoded key data.
 * @param {"public"|"private"} [type="public"] - Key block type.
 * @return {string}
 */
export function formatPEM(value, type = "public") {
    const label = type === "private" ? "PRIVATE KEY" : "PUBLIC KEY";
    const base64 = base64UrlToBase64(value);
    const lines = base64.match(/.{1,64}/g) || [];

    return [
        `-----BEGIN ${label}-----`,
        ...lines,
        `-----END ${label}-----`
    ].join("\n");
}
