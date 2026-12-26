/**
 * Stellar Transaction Builder, Cryptographic Signer & Deterministic ClaimableBalanceID Computer
 * Supports:
 *  - Native On-Chain AI Agent Milestone Escrow (CreateClaimableBalance + Time Predicates + ManageData proof)
 *  - On-Chain Milestone Settlement Claim (ClaimClaimableBalance)
 *  - Atomic Streaming Micropayments (Payment + MemoHash deliverable proof)
 *  - Unsigned XDR export for Freighter Browser Wallet signing
 */

import crypto from 'node:crypto';
import {
  ENVELOPE_TYPE,
  XdrWriter,
  encodePublicKey,
  encodeTransactionV1,
  encodeTransactionEnvelopeV1
} from './xdr.mjs';

export const TESTNET_NETWORK_PASSPHRASE = 'Test SDF Network ; September 2015';
export const PUBLIC_NETWORK_PASSPHRASE = 'Public Global Stellar Network ; September 2015';

/**
 * Compute 32-byte network ID = SHA256(networkPassphrase).
 * @param {string} networkPassphrase
 * @returns {Buffer}
 */
export function getNetworkId(networkPassphrase = TESTNET_NETWORK_PASSPHRASE) {
  return crypto.createHash('sha256').update(networkPassphrase, 'utf8').digest();
}

/**
 * Compute SHA-256 transaction hash for signing & Horizon identification.
 * @param {Buffer} txV1Bytes
 * @param {string} networkPassphrase
 * @returns {Buffer} 32-byte hash
 */
export function computeTransactionHash(txV1Bytes, networkPassphrase = TESTNET_NETWORK_PASSPHRASE) {
  const w = new XdrWriter();
  w.writeFixedOpaque(getNetworkId(networkPassphrase));
  w.writeUInt32(ENVELOPE_TYPE.TX);
  w.writeRaw(txV1Bytes);
  return crypto.createHash('sha256').update(w.toBuffer()).digest();
}

/**
 * Deterministically compute Stellar ClaimableBalanceID (72-char hex) for a CreateClaimableBalance operation.
 * Matches Stellar Core `HashIDPreimage::ENVELOPE_TYPE_OP_ID (6)` specification:
 *   SHA256( uint32(6) || AccountID(sourceAccount) || int64(seqNum) || uint32(opIndex) )
 *
 * @param {{ sourceAccount: string, seqNum: string|bigint|number, opIndex?: number }} params
 * @returns {string} 72-character lowercase hex string (`00000000` + 64-char sha256)
 */
export function computeClaimableBalanceId({
  sourceAccount,
  seqNum,
  opIndex = 0
}) {
  const w = new XdrWriter();
  w.writeUInt32(ENVELOPE_TYPE.OP_ID);
  encodePublicKey(w, sourceAccount);
  w.writeInt64(BigInt(seqNum));
  w.writeUInt32(opIndex >>> 0);
  const hashHex = crypto.createHash('sha256').update(w.toBuffer()).digest('hex');
  return `00000000${hashHex}`;
}

/**
 * Compute SHA-256 cryptographic proof digest for an AI agent deliverable payload.
 * @param {string|object} deliverable
 * @returns {string} 64-char lowercase hex SHA-256 digest
 */
export function hashDeliverableProof(deliverable) {
  const canonical = typeof deliverable === 'string'
    ? deliverable
    : JSON.stringify(deliverable, Object.keys(deliverable).sort());
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Build, hash, and optionally sign a Stellar TransactionV1 envelope.
 */
export function buildStellarTransaction({
  sourceAccount,
  seqNum,
  operations,
  memo = null,
  timeBounds = null,
  baseFeePerOp = 1000,
  networkPassphrase = TESTNET_NETWORK_PASSPHRASE,
  signers = []
}) {
  const fee = Math.max(100, Number(baseFeePerOp)) * operations.length;
  const txV1Bytes = encodeTransactionV1({
    sourceAccount,
    fee,
    seqNum: BigInt(seqNum),
    timeBounds,
    memo,
    operations
  });

  const txHashBuf = computeTransactionHash(txV1Bytes, networkPassphrase);
  const signatures = signers.map((kp) => ({
    hint: kp.signatureHint(),
    signature: kp.sign(txHashBuf)
  }));

  const envelopeBytes = encodeTransactionEnvelopeV1(txV1Bytes, signatures);
  return {
    txHash: txHashBuf.toString('hex'),
    feeStroops: fee,
    seqNum: BigInt(seqNum).toString(),
    envelopeXdr: envelopeBytes.toString('base64'),
    signed: signatures.length > 0,
    signatureCount: signatures.length
  };
}

/**
 * Build a Milestone Escrow transaction using Stellar's native Claimable Balance protocol + ManageData state anchor.
 *
 * Claim Predicates:
 * - AI Agent (`agentPublicKey`): can claim immediately once deliverable is verified (or after optional `unlockAfterUnix`),
 *   and strictly BEFORE `expiryUnix` (enforced via `beforeAbsoluteTime` or `and(not(beforeAbsoluteTime(unlock)), beforeAbsoluteTime(expiry))`).
 * - Client (`clientPublicKey`): can automatically claw back / refund AFTER `expiryUnix` (`not(beforeAbsoluteTime(expiryUnix))`).
 */
export function buildMilestoneEscrowTx({
  clientPublicKey,
  agentPublicKey,
  seqNum,
  amountXlm,
  escrowId,
  specHashHex,
  expiryUnix,
  unlockAfterUnix = 0,
  networkPassphrase = TESTNET_NETWORK_PASSPHRASE,
  signerKeypair = null
}) {
  const nowSec = Math.floor(Date.now() / 1000);
  const safeExpiry = Number(expiryUnix) > nowSec ? Number(expiryUnix) : nowSec + 3600;

  let agentPredicate;
  if (unlockAfterUnix && Number(unlockAfterUnix) > nowSec && Number(unlockAfterUnix) < safeExpiry) {
    agentPredicate = {
      type: 'and',
      predicates: [
        { type: 'not', predicate: { type: 'beforeAbsoluteTime', timestamp: Number(unlockAfterUnix) } },
        { type: 'beforeAbsoluteTime', timestamp: safeExpiry }
      ]
    };
  } else {
    agentPredicate = {
      type: 'beforeAbsoluteTime',
      timestamp: safeExpiry
    };
  }

  const clientRefundPredicate = {
    type: 'not',
    predicate: { type: 'beforeAbsoluteTime', timestamp: safeExpiry }
  };

  const operations = [
    {
      type: 'createClaimableBalance',
      asset: { type: 'native' },
      amount: String(amountXlm),
      claimants: [
        { destination: agentPublicKey, predicate: agentPredicate },
        { destination: clientPublicKey, predicate: clientRefundPredicate }
      ]
    }
  ];

  // Anchor the milestone specification hash directly on-chain in account ManageData
  if (escrowId && specHashHex) {
    operations.push({
      type: 'manageData',
      name: `orbit:${String(escrowId).slice(0, 50)}`,
      value: String(specHashHex).slice(0, 64)
    });
  }

  const tx = buildStellarTransaction({
    sourceAccount: clientPublicKey,
    seqNum,
    operations,
    memo: specHashHex && /^[0-9a-f]{64}$/i.test(specHashHex)
      ? { type: 'hash', value: specHashHex }
      : { type: 'text', value: `OrbitPay:${String(escrowId).slice(0, 18)}` },
    networkPassphrase,
    signers: signerKeypair ? [signerKeypair] : []
  });

  const expectedBalanceId = computeClaimableBalanceId({
    sourceAccount: clientPublicKey,
    seqNum,
    opIndex: 0
  });

  return {
    ...tx,
    expectedBalanceId,
    expiryUnix: safeExpiry
  };
}

/**
 * Build a ClaimClaimableBalance transaction so the AI Agent (or Client after expiry) settles the escrow on-chain.
 */
export function buildClaimEscrowTx({
  claimerPublicKey,
  seqNum,
  balanceId,
  deliverableProofHashHex = null,
  escrowId = null,
  networkPassphrase = TESTNET_NETWORK_PASSPHRASE,
  signerKeypair = null
}) {
  const operations = [
    {
      type: 'claimClaimableBalance',
      balanceId
    }
  ];

  if (escrowId && deliverableProofHashHex) {
    operations.push({
      type: 'manageData',
      name: `proof:${String(escrowId).slice(0, 50)}`,
      value: String(deliverableProofHashHex).slice(0, 64)
    });
  }

  return buildStellarTransaction({
    sourceAccount: claimerPublicKey,
    seqNum,
    operations,
    memo: deliverableProofHashHex && /^[0-9a-f]{64}$/i.test(deliverableProofHashHex)
      ? { type: 'hash', value: deliverableProofHashHex }
      : { type: 'text', value: 'OrbitPay:Claim' },
    networkPassphrase,
    signers: signerKeypair ? [signerKeypair] : []
  });
}

/**
 * Build an atomic Streaming AI Micropayment transaction (Payment + optional SHA-256 metered usage proof in MEMO_HASH).
 */
export function buildStreamingMicropaymentTx({
  senderPublicKey,
  recipientPublicKey,
  seqNum,
  amountXlm,
  usageProofHashHex = null,
  memoText = null,
  networkPassphrase = TESTNET_NETWORK_PASSPHRASE,
  signerKeypair = null
}) {
  const memo = usageProofHashHex && /^[0-9a-f]{64}$/i.test(usageProofHashHex)
    ? { type: 'hash', value: usageProofHashHex }
    : memoText
      ? { type: 'text', value: String(memoText).slice(0, 28) }
      : { type: 'text', value: 'OrbitPay:Stream' };

  return buildStellarTransaction({
    sourceAccount: senderPublicKey,
    seqNum,
    operations: [
      {
        type: 'payment',
        destination: recipientPublicKey,
        asset: { type: 'native' },
        amount: String(amountXlm)
      }
    ],
    memo,
    networkPassphrase,
    signers: signerKeypair ? [signerKeypair] : []
  });
}
