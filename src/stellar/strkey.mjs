/**
 * Stellar StrKey (RFC 4648 Base32 + CRC16-XModem) & Ed25519 Keypair Utilities
 * Zero external dependencies — built purely on Node.js native `node:crypto`.
 */

import crypto from 'node:crypto';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const BASE32_LOOKUP = new Uint8Array(128).fill(255);
for (let i = 0; i < BASE32_ALPHABET.length; i++) {
  BASE32_LOOKUP[BASE32_ALPHABET.charCodeAt(i)] = i;
}

export const VERSION_BYTES = Object.freeze({
  ed25519PublicKey: 6 << 3,   // 'G' (0x30)
  ed25519SecretSeed: 18 << 3, // 'S' (0x90)
  preAuthTx: 19 << 3,         // 'T' (0x98)
  sha256Hash: 23 << 3,        // 'X' (0xb8)
  claimableBalance: 1 << 3    // 'B' (0x08)
});

// RFC 8410 ASN.1 DER prefixes for Ed25519 raw 32-byte keys
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/**
 * Compute CRC16-XModem checksum (poly 0x1021, init 0x0000).
 * @param {Uint8Array|Buffer} data
 * @returns {number} 16-bit unsigned integer
 */
export function crc16xmodem(data) {
  let crc = 0x0000;
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i] << 8;
    for (let bit = 0; bit < 8; bit++) {
      if ((crc & 0x8000) !== 0) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc;
}

/**
 * Encode bytes to RFC 4648 Base32 (no padding, as required by Stellar StrKey).
 * @param {Uint8Array|Buffer} buffer
 * @returns {string}
 */
export function base32Encode(buffer) {
  let bits = 0;
  let value = 0;
  let output = '';
  for (let i = 0; i < buffer.length; i++) {
    value = (value << 8) | buffer[i];
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

/**
 * Decode RFC 4648 Base32 string (without padding) into a Buffer.
 * @param {string} input
 * @returns {Buffer}
 */
export function base32Decode(input) {
  if (typeof input !== 'string' || input.length === 0) {
    throw new Error('Invalid Base32 input: must be a non-empty string');
  }
  const clean = input.replace(/=+$/, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (let i = 0; i < clean.length; i++) {
    const code = clean.charCodeAt(i);
    if (code >= 128 || BASE32_LOOKUP[code] === 255) {
      throw new Error(`Invalid Base32 character at index ${i}`);
    }
    value = (value << 5) | BASE32_LOOKUP[code];
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  if (bits > 0 && (value & ((1 << bits) - 1)) !== 0) {
    throw new Error('Invalid Base32 trailing bits');
  }
  return Buffer.from(out);
}

/**
 * Encode raw payload with Stellar version byte and 2-byte little-endian CRC16-XModem.
 * @param {number} versionByte
 * @param {Buffer|Uint8Array} payload
 * @returns {string}
 */
export function encodeCheck(versionByte, payload) {
  const payloadBuf = Buffer.from(payload);
  const versioned = Buffer.allocUnsafe(1 + payloadBuf.length);
  versioned[0] = versionByte;
  payloadBuf.copy(versioned, 1);

  const checksum = crc16xmodem(versioned);
  const full = Buffer.allocUnsafe(versioned.length + 2);
  versioned.copy(full, 0);
  full[versioned.length] = checksum & 0xff;
  full[versioned.length + 1] = (checksum >>> 8) & 0xff;

  return base32Encode(full);
}

/**
 * Decode and validate a Stellar StrKey string.
 * @param {number} expectedVersionByte
 * @param {string} encoded
 * @returns {Buffer} raw payload bytes
 */
export function decodeCheck(expectedVersionByte, encoded) {
  if (typeof encoded !== 'string') {
    throw new Error('StrKey must be a string');
  }
  if (encoded !== encoded.toUpperCase()) {
    throw new Error('StrKey must be uppercase');
  }
  const decoded = base32Decode(encoded);
  if (decoded.length < 4) {
    throw new Error('StrKey too short');
  }
  const versionByte = decoded[0];
  if (versionByte !== expectedVersionByte) {
    throw new Error(`Unexpected StrKey version byte: got 0x${versionByte.toString(16)}, expected 0x${expectedVersionByte.toString(16)}`);
  }
  const dataWithoutChecksum = decoded.subarray(0, decoded.length - 2);
  const expectedCrc = decoded[decoded.length - 2] | (decoded[decoded.length - 1] << 8);
  const actualCrc = crc16xmodem(dataWithoutChecksum);
  if (expectedCrc !== actualCrc) {
    throw new Error('Invalid StrKey checksum');
  }
  return Buffer.from(decoded.subarray(1, decoded.length - 2));
}

export function encodeEd25519PublicKey(rawPublicKey32) {
  if (rawPublicKey32.length !== 32) {
    throw new Error('Ed25519 public key must be exactly 32 bytes');
  }
  return encodeCheck(VERSION_BYTES.ed25519PublicKey, rawPublicKey32);
}

export function decodeEd25519PublicKey(publicKeyStr) {
  const raw = decodeCheck(VERSION_BYTES.ed25519PublicKey, publicKeyStr);
  if (raw.length !== 32) {
    throw new Error('Decoded Ed25519 public key must be 32 bytes');
  }
  return raw;
}

export function encodeEd25519SecretSeed(rawSeed32) {
  if (rawSeed32.length !== 32) {
    throw new Error('Ed25519 secret seed must be exactly 32 bytes');
  }
  return encodeCheck(VERSION_BYTES.ed25519SecretSeed, rawSeed32);
}

export function decodeEd25519SecretSeed(secretStr) {
  const raw = decodeCheck(VERSION_BYTES.ed25519SecretSeed, secretStr);
  if (raw.length !== 32) {
    throw new Error('Decoded Ed25519 secret seed must be 32 bytes');
  }
  return raw;
}

export function isValidEd25519PublicKey(str) {
  try {
    if (typeof str !== 'string' || str.length !== 56 || !str.startsWith('G')) {
      return false;
    }
    decodeEd25519PublicKey(str);
    return true;
  } catch {
    return false;
  }
}

export function isValidEd25519SecretSeed(str) {
  try {
    if (typeof str !== 'string' || str.length !== 56 || !str.startsWith('S')) {
      return false;
    }
    decodeEd25519SecretSeed(str);
    return true;
  } catch {
    return false;
  }
}

/**
 * Stellar Ed25519 Keypair backed by Node.js native `node:crypto`.
 */
export class StellarKeypair {
  /**
   * @param {{ rawPublicKey: Buffer, rawSecretSeed?: Buffer|null }} opts
   */
  constructor({ rawPublicKey, rawSecretSeed = null }) {
    if (!Buffer.isBuffer(rawPublicKey) || rawPublicKey.length !== 32) {
      throw new Error('rawPublicKey must be a 32-byte Buffer');
    }
    this._rawPublicKey = Buffer.from(rawPublicKey);
    this._rawSecretSeed = rawSecretSeed ? Buffer.from(rawSecretSeed) : null;
    this._publicKeyObj = crypto.createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, this._rawPublicKey]),
      format: 'der',
      type: 'spki'
    });
    this._privateKeyObj = this._rawSecretSeed
      ? crypto.createPrivateKey({
          key: Buffer.concat([ED25519_PKCS8_PREFIX, this._rawSecretSeed]),
          format: 'der',
          type: 'pkcs8'
        })
      : null;
  }

  /**
   * Generate a cryptographically secure random Stellar Ed25519 keypair.
   * @returns {StellarKeypair}
   */
  static random() {
    const rawSecretSeed = crypto.randomBytes(32);
    return StellarKeypair.fromRawEd25519Seed(rawSecretSeed);
  }

  /**
   * Derive a keypair deterministically from a 32-byte raw Ed25519 seed.
   * @param {Buffer|Uint8Array} rawSeed32
   * @returns {StellarKeypair}
   */
  static fromRawEd25519Seed(rawSeed32) {
    const seed = Buffer.from(rawSeed32);
    if (seed.length !== 32) {
      throw new Error('Seed must be exactly 32 bytes');
    }
    const privObj = crypto.createPrivateKey({
      key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
      format: 'der',
      type: 'pkcs8'
    });
    const pubDer = crypto.createPublicKey(privObj).export({ format: 'der', type: 'spki' });
    const rawPublicKey = Buffer.from(pubDer.subarray(pubDer.length - 32));
    return new StellarKeypair({ rawPublicKey, rawSecretSeed: seed });
  }

  /**
   * Instantiate a signing keypair from a Stellar `S...` secret seed string.
   * @param {string} secretSeedStr
   * @returns {StellarKeypair}
   */
  static fromSecret(secretSeedStr) {
    const rawSeed = decodeEd25519SecretSeed(secretSeedStr);
    return StellarKeypair.fromRawEd25519Seed(rawSeed);
  }

  /**
   * Instantiate a public-only keypair from a Stellar `G...` public key string.
   * @param {string} publicKeyStr
   * @returns {StellarKeypair}
   */
  static fromPublicKey(publicKeyStr) {
    const rawPublicKey = decodeEd25519PublicKey(publicKeyStr);
    return new StellarKeypair({ rawPublicKey, rawSecretSeed: null });
  }

  publicKey() {
    return encodeEd25519PublicKey(this._rawPublicKey);
  }

  secret() {
    if (!this._rawSecretSeed) {
      throw new Error('Keypair does not contain a secret seed');
    }
    return encodeEd25519SecretSeed(this._rawSecretSeed);
  }

  rawPublicKey() {
    return Buffer.from(this._rawPublicKey);
  }

  signatureHint() {
    return Buffer.from(this._rawPublicKey.subarray(28, 32));
  }

  canSign() {
    return this._privateKeyObj !== null;
  }

  /**
   * Sign arbitrary bytes (e.g., 32-byte Stellar transaction hash) using Ed25519.
   * @param {Buffer|Uint8Array} data
   * @returns {Buffer} 64-byte raw Ed25519 signature
   */
  sign(data) {
    if (!this._privateKeyObj) {
      throw new Error('Cannot sign without a secret key');
    }
    return crypto.sign(null, Buffer.from(data), this._privateKeyObj);
  }

  /**
   * Verify a 64-byte Ed25519 signature against this keypair's public key.
   * @param {Buffer|Uint8Array} data
   * @param {Buffer|Uint8Array} signature
   * @returns {boolean}
   */
  verify(data, signature) {
    return crypto.verify(null, Buffer.from(data), this._publicKeyObj, Buffer.from(signature));
  }
}
