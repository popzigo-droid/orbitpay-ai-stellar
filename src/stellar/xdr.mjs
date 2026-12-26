/**
 * Zero-dependency Stellar Protocol XDR (RFC 4506) Binary Encoder
 * Compatible with Stellar Core Protocol 21–24 & Horizon 30.x (TransactionV1 Envelopes).
 */

import { decodeEd25519PublicKey } from './strkey.mjs';

export const STROOPS_PER_XLM = 10_000_000n;

export const ENVELOPE_TYPE = Object.freeze({
  TX: 2,
  OP_ID: 6
});

export const OPERATION_TYPE = Object.freeze({
  PAYMENT: 1,
  MANAGE_DATA: 10,
  CREATE_CLAIMABLE_BALANCE: 14,
  CLAIM_CLAIMABLE_BALANCE: 15
});

export const MEMO_TYPE = Object.freeze({
  NONE: 0,
  TEXT: 1,
  ID: 2,
  HASH: 3
});

export const CLAIM_PREDICATE_TYPE = Object.freeze({
  UNCONDITIONAL: 0,
  AND: 1,
  OR: 2,
  NOT: 3,
  BEFORE_ABSOLUTE_TIME: 4,
  BEFORE_RELATIVE_TIME: 5
});

/**
 * Convert a decimal XLM string or number (e.g. "12.5" or 0.05) into exact BigInt stroops.
 * @param {string|number|bigint} xlmAmount
 * @returns {bigint}
 */
export function xlmToStroops(xlmAmount) {
  if (typeof xlmAmount === 'bigint') {
    if (xlmAmount <= 0n) throw new Error('Amount must be positive');
    return xlmAmount;
  }
  const str = String(xlmAmount).trim();
  if (!/^\d+(\.\d{1,7})?$/.test(str)) {
    throw new Error(`Invalid XLM amount "${str}": max 7 decimal places, must be positive`);
  }
  const [whole, frac = ''] = str.split('.');
  const paddedFrac = frac.padEnd(7, '0');
  const stroops = BigInt(whole) * STROOPS_PER_XLM + BigInt(paddedFrac);
  if (stroops <= 0n) {
    throw new Error('XLM amount must be greater than 0');
  }
  return stroops;
}

/**
 * Convert stroops (BigInt or integer string) to human-readable XLM decimal string.
 * @param {bigint|number|string} stroopsInput
 * @returns {string}
 */
export function stroopsToXlm(stroopsInput) {
  const s = BigInt(stroopsInput);
  const neg = s < 0n;
  const abs = neg ? -s : s;
  const whole = abs / STROOPS_PER_XLM;
  const frac = (abs % STROOPS_PER_XLM).toString().padStart(7, '0').replace(/0+$/, '');
  const formatted = frac.length > 0 ? `${whole}.${frac}` : `${whole}.0`;
  return neg ? `-${formatted}` : formatted;
}

/**
 * Low-level big-endian XDR binary buffer writer.
 */
export class XdrWriter {
  constructor() {
    /** @type {Buffer[]} */
    this.chunks = [];
  }

  writeUInt32(val) {
    const b = Buffer.allocUnsafe(4);
    b.writeUInt32BE(val >>> 0, 0);
    this.chunks.push(b);
    return this;
  }

  writeInt32(val) {
    const b = Buffer.allocUnsafe(4);
    b.writeInt32BE(val | 0, 0);
    this.chunks.push(b);
    return this;
  }

  writeInt64(val) {
    const b = Buffer.allocUnsafe(8);
    b.writeBigInt64BE(BigInt(val), 0);
    this.chunks.push(b);
    return this;
  }

  writeUInt64(val) {
    const b = Buffer.allocUnsafe(8);
    b.writeBigUInt64BE(BigInt(val), 0);
    this.chunks.push(b);
    return this;
  }

  writeFixedOpaque(buf) {
    const raw = Buffer.from(buf);
    this.chunks.push(raw);
    const pad = (4 - (raw.length % 4)) % 4;
    if (pad > 0) {
      this.chunks.push(Buffer.alloc(pad, 0));
    }
    return this;
  }

  writeVarOpaque(buf, maxLen = 0xffffffff) {
    const raw = Buffer.from(buf);
    if (raw.length > maxLen) {
      throw new Error(`Opaque payload exceeds max length ${maxLen} (got ${raw.length})`);
    }
    this.writeUInt32(raw.length);
    return this.writeFixedOpaque(raw);
  }

  writeString(str, maxLen = 0xffffffff) {
    const raw = Buffer.from(String(str), 'utf8');
    return this.writeVarOpaque(raw, maxLen);
  }

  writeRaw(buf) {
    this.chunks.push(Buffer.from(buf));
    return this;
  }

  toBuffer() {
    return Buffer.concat(this.chunks);
  }
}

export function encodePublicKey(w, publicKeyStr) {
  const raw = decodeEd25519PublicKey(publicKeyStr);
  w.writeUInt32(0); // PUBLIC_KEY_TYPE_ED25519
  w.writeFixedOpaque(raw);
}

export function encodeMuxedAccount(w, publicKeyStr) {
  const raw = decodeEd25519PublicKey(publicKeyStr);
  w.writeUInt32(0); // KEY_TYPE_ED25519
  w.writeFixedOpaque(raw);
}

export function encodeAsset(w, asset = { type: 'native' }) {
  if (!asset || asset.type === 'native' || asset.code === 'XLM') {
    w.writeUInt32(0); // ASSET_TYPE_NATIVE
    return;
  }
  const codeBytes = Buffer.from(asset.code, 'ascii');
  if (codeBytes.length >= 1 && codeBytes.length <= 4) {
    w.writeUInt32(1); // ASSET_TYPE_CREDIT_ALPHANUM4
    const padded = Buffer.alloc(4, 0);
    codeBytes.copy(padded);
    w.writeFixedOpaque(padded);
    encodePublicKey(w, asset.issuer);
  } else if (codeBytes.length >= 5 && codeBytes.length <= 12) {
    w.writeUInt32(2); // ASSET_TYPE_CREDIT_ALPHANUM12
    const padded = Buffer.alloc(12, 0);
    codeBytes.copy(padded);
    w.writeFixedOpaque(padded);
    encodePublicKey(w, asset.issuer);
  } else {
    throw new Error(`Invalid asset code length: "${asset.code}"`);
  }
}

export function encodeMemo(w, memo = null) {
  if (!memo || memo.type === 'none') {
    w.writeUInt32(MEMO_TYPE.NONE);
    return;
  }
  if (memo.type === 'text') {
    const raw = Buffer.from(String(memo.value), 'utf8');
    if (raw.length > 28) {
      throw new Error(`MEMO_TEXT max 28 bytes (got ${raw.length})`);
    }
    w.writeUInt32(MEMO_TYPE.TEXT);
    w.writeVarOpaque(raw, 28);
    return;
  }
  if (memo.type === 'id') {
    w.writeUInt32(MEMO_TYPE.ID);
    w.writeUInt64(BigInt(memo.value));
    return;
  }
  if (memo.type === 'hash') {
    const buf = typeof memo.value === 'string' ? Buffer.from(memo.value, 'hex') : Buffer.from(memo.value);
    if (buf.length !== 32) {
      throw new Error(`MEMO_HASH must be exactly 32 bytes (got ${buf.length})`);
    }
    w.writeUInt32(MEMO_TYPE.HASH);
    w.writeFixedOpaque(buf);
    return;
  }
  throw new Error(`Unsupported memo type: ${memo.type}`);
}

export function encodeClaimPredicate(w, pred) {
  if (!pred || pred.type === 'unconditional') {
    w.writeUInt32(CLAIM_PREDICATE_TYPE.UNCONDITIONAL);
    return;
  }
  if (pred.type === 'beforeAbsoluteTime') {
    w.writeUInt32(CLAIM_PREDICATE_TYPE.BEFORE_ABSOLUTE_TIME);
    w.writeInt64(BigInt(pred.timestamp));
    return;
  }
  if (pred.type === 'beforeRelativeTime') {
    w.writeUInt32(CLAIM_PREDICATE_TYPE.BEFORE_RELATIVE_TIME);
    w.writeInt64(BigInt(pred.seconds));
    return;
  }
  if (pred.type === 'not') {
    w.writeUInt32(CLAIM_PREDICATE_TYPE.NOT);
    w.writeUInt32(1); // optional present
    encodeClaimPredicate(w, pred.predicate);
    return;
  }
  if (pred.type === 'and' || pred.type === 'or') {
    if (!Array.isArray(pred.predicates) || pred.predicates.length !== 2) {
      throw new Error(`ClaimPredicate ${pred.type} requires exactly 2 sub-predicates`);
    }
    w.writeUInt32(pred.type === 'and' ? CLAIM_PREDICATE_TYPE.AND : CLAIM_PREDICATE_TYPE.OR);
    w.writeUInt32(2);
    encodeClaimPredicate(w, pred.predicates[0]);
    encodeClaimPredicate(w, pred.predicates[1]);
    return;
  }
  throw new Error(`Unsupported ClaimPredicate type: ${pred.type}`);
}

export function encodeOperation(w, op) {
  // Optional operation sourceAccount
  if (op.sourceAccount) {
    w.writeUInt32(1);
    encodeMuxedAccount(w, op.sourceAccount);
  } else {
    w.writeUInt32(0);
  }

  switch (op.type) {
    case 'payment': {
      w.writeUInt32(OPERATION_TYPE.PAYMENT);
      encodeMuxedAccount(w, op.destination);
      encodeAsset(w, op.asset);
      w.writeInt64(xlmToStroops(op.amount));
      break;
    }
    case 'manageData': {
      w.writeUInt32(OPERATION_TYPE.MANAGE_DATA);
      w.writeString(op.name, 64);
      if (op.value === null || op.value === undefined) {
        w.writeUInt32(0); // delete key
      } else {
        const valBuf = Buffer.isBuffer(op.value) ? op.value : Buffer.from(String(op.value), 'utf8');
        w.writeUInt32(1);
        w.writeVarOpaque(valBuf, 64);
      }
      break;
    }
    case 'createClaimableBalance': {
      if (!Array.isArray(op.claimants) || op.claimants.length === 0 || op.claimants.length > 10) {
        throw new Error('createClaimableBalance requires 1..10 claimants');
      }
      w.writeUInt32(OPERATION_TYPE.CREATE_CLAIMABLE_BALANCE);
      encodeAsset(w, op.asset);
      w.writeInt64(xlmToStroops(op.amount));
      w.writeUInt32(op.claimants.length);
      for (const claimant of op.claimants) {
        w.writeUInt32(0); // CLAIMANT_TYPE_V0
        encodePublicKey(w, claimant.destination);
        encodeClaimPredicate(w, claimant.predicate);
      }
      break;
    }
    case 'claimClaimableBalance': {
      const hex = String(op.balanceId || '').trim().toLowerCase();
      if (!/^[0-9a-f]{72}$/.test(hex) || !hex.startsWith('00000000')) {
        throw new Error(`Invalid ClaimableBalanceID hex: expected 72 hex chars starting with 00000000`);
      }
      w.writeUInt32(OPERATION_TYPE.CLAIM_CLAIMABLE_BALANCE);
      w.writeFixedOpaque(Buffer.from(hex, 'hex'));
      break;
    }
    default:
      throw new Error(`Unsupported Stellar operation type: ${op.type}`);
  }
}

/**
 * Encode a Stellar Transaction (v1) into raw XDR bytes.
 */
export function encodeTransactionV1({
  sourceAccount,
  fee,
  seqNum,
  timeBounds = null,
  memo = null,
  operations = []
}) {
  if (!Array.isArray(operations) || operations.length === 0) {
    throw new Error('Transaction must contain at least 1 operation');
  }
  const w = new XdrWriter();
  encodeMuxedAccount(w, sourceAccount);
  w.writeUInt32(Number(fee));
  w.writeInt64(BigInt(seqNum));

  // Preconditions union
  if (timeBounds && (timeBounds.minTime || timeBounds.maxTime)) {
    w.writeUInt32(1); // PRECOND_TIME
    w.writeUInt64(BigInt(timeBounds.minTime || 0));
    w.writeUInt64(BigInt(timeBounds.maxTime || 0));
  } else {
    w.writeUInt32(0); // PRECOND_NONE
  }

  encodeMemo(w, memo);
  w.writeUInt32(operations.length);
  for (const op of operations) {
    encodeOperation(w, op);
  }
  w.writeUInt32(0); // TransactionExt v0
  return w.toBuffer();
}

/**
 * Encode a complete TransactionEnvelope (ENVELOPE_TYPE_TX = 2) with optional signatures.
 * @param {Buffer} txV1Bytes
 * @param {Array<{ hint: Buffer, signature: Buffer }>} signatures
 * @returns {Buffer}
 */
export function encodeTransactionEnvelopeV1(txV1Bytes, signatures = []) {
  const w = new XdrWriter();
  w.writeUInt32(ENVELOPE_TYPE.TX);
  w.writeRaw(txV1Bytes);
  w.writeUInt32(signatures.length);
  for (const sig of signatures) {
    if (sig.hint.length !== 4) throw new Error('Signature hint must be 4 bytes');
    if (sig.signature.length !== 64) throw new Error('Ed25519 signature must be 64 bytes');
    w.writeFixedOpaque(sig.hint);
    w.writeVarOpaque(sig.signature, 64);
  }
  return w.toBuffer();
}
