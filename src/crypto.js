import { hkdfSync, randomBytes } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";

import { chacha20poly1305 } from "@noble/ciphers/chacha.js";

const PROTOCOL = "amigolang-bridge-v1";
const SALT = Buffer.from(PROTOCOL, "utf8");
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const MAX_INFLATED_BYTES = 64 * 1024;

export const SECRET_BYTES = 32;

/** Request numbers live above this value, so a lost request never looks like a missed word list. */
export const PROGRESS_NUMBER_BASE = 2 ** 50;

/** Derives the mailbox identifiers and the encryption key from the pairing secret. */
export function deriveKeys(secret) {
  if (secret.length !== SECRET_BYTES) throw new Error("Pairing secret must be 32 bytes");
  const box = Buffer.from(hkdfSync("sha256", secret, SALT, "box", 16));
  const ackBox = Buffer.from(hkdfSync("sha256", secret, SALT, "ack", 16));
  const encKey = Buffer.from(hkdfSync("sha256", secret, SALT, "enc", 32));
  return { boxID: box.toString("base64url"), ackBoxID: ackBox.toString("base64url"), encKey };
}

export function messageAAD(boxID, n) {
  return Buffer.from(`${PROTOCOL}/msg/${boxID}/${n}`, "utf8");
}

export function handshakeAAD(boxID) {
  return Buffer.from(`${PROTOCOL}/handshake/${boxID}`, "utf8");
}

export function pairingAckAAD(boxID) {
  return Buffer.from(`${PROTOCOL}/pair-ack/${boxID}`, "utf8");
}

export function progressAAD(boxID, requestID) {
  return Buffer.from(`${PROTOCOL}/progress/${boxID}/${requestID}`, "utf8");
}

/** One-time mailbox for the answer to a progress request. */
export function progressBoxID(encKey, requestID) {
  return Buffer.from(hkdfSync("sha256", encKey, SALT, `progress/${requestID}`, 16)).toString("base64url");
}

// The Node runtime built into Claude Desktop (Electron) has no ChaCha20 in `node:crypto`.
function cipher(key, nonce, aad) {
  return chacha20poly1305(new Uint8Array(key), new Uint8Array(nonce), new Uint8Array(aad));
}

/** Encrypts to `base64url(nonce || ciphertext || tag)`. */
export function seal(plaintext, key, aad, nonce = randomBytes(NONCE_BYTES)) {
  const body = cipher(key, nonce, aad).encrypt(new Uint8Array(plaintext));
  return Buffer.concat([nonce, body]).toString("base64url");
}

export function open(sealed, key, aad) {
  const data = Buffer.from(sealed, "base64url");
  if (data.length < NONCE_BYTES + TAG_BYTES) throw new Error("Sealed data is too short");
  const body = new Uint8Array(data.subarray(NONCE_BYTES));
  return Buffer.from(cipher(key, data.subarray(0, NONCE_BYTES), aad).decrypt(body));
}

export function deflate(json) {
  return deflateRawSync(Buffer.from(JSON.stringify(json), "utf8"), { level: 9 });
}

export function inflate(data) {
  return JSON.parse(inflateRawSync(data, { maxOutputLength: MAX_INFLATED_BYTES }).toString("utf8"));
}

/** Compresses and encrypts a word list for message number `n`. */
export function sealMessage(message, { encKey, boxID, n, nonce }) {
  return seal(deflate(message), encKey, messageAAD(boxID, n), nonce);
}

export function openMessage(sealed, { encKey, boxID, n }) {
  return inflate(open(sealed, encKey, messageAAD(boxID, n)));
}

/** Reads the push address that the iPhone left for this computer. */
export function openHandshake(blob, { encKey, boxID }) {
  const value = JSON.parse(open(blob, encKey, handshakeAAD(boxID)).toString("utf8"));
  if (typeof value.a !== "string" || !Number.isSafeInteger(value.t)) throw new Error("Malformed handshake");
  return { address: value.a, issuedAt: value.t };
}

export function sealHandshake({ address, issuedAt }, { encKey, boxID, nonce }) {
  const plaintext = Buffer.from(JSON.stringify({ a: address, t: issuedAt }), "utf8");
  return seal(plaintext, encKey, handshakeAAD(boxID), nonce);
}

/** The computer's answer to a pairing. `ok` is true only after the pairing is stored on this computer. */
export function sealPairingAck(ok, { encKey, boxID, nonce }) {
  return seal(Buffer.from(JSON.stringify({ ok }), "utf8"), encKey, pairingAckAAD(boxID), nonce);
}

export function openPairingAck(sealed, { encKey, boxID }) {
  return JSON.parse(open(sealed, encKey, pairingAckAAD(boxID)).toString("utf8")).ok === true;
}

export function sealProgress(value, { encKey, boxID, requestID, nonce }) {
  return seal(deflate(value), encKey, progressAAD(boxID, requestID), nonce);
}

export function openProgress(sealed, { encKey, boxID, requestID }) {
  return inflate(open(sealed, encKey, progressAAD(boxID, requestID)));
}

/** Builds the text shown as a QR code. The name is percent-encoded, so it cannot add fields. */
export function pairingURI(secret, computerName) {
  return `amigolang-pair:1:${secret.toString("base64url")}:${encodeURIComponent(computerName)}`;
}
