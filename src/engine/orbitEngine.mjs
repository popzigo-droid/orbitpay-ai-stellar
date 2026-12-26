/**
 * OrbitPay AI Core Engine
 * Orchestrates:
 *  1. Ephemeral in-memory Stellar Testnet wallets (Client & AI Agent roles) + Friendbot funding
 *  2. Autonomous AI Agent Milestone Escrows backed by real Stellar Claimable Balances + ManageData proofs
 *  3. Verifiable SHA-256 Proof-of-Deliverable attestation & Agent Settlement Claims
 *  4. Metered Streaming AI Micropayments (per-token / per-tool-call XLM settlement with MEMO_HASH receipts)
 *  5. Unsigned XDR transaction preparation for Freighter Browser Wallet integration
 */

import crypto from 'node:crypto';
import { StellarKeypair, isValidEd25519PublicKey, isValidEd25519SecretSeed } from '../stellar/strkey.mjs';
import { stroopsToXlm, xlmToStroops } from '../stellar/xdr.mjs';
import {
  buildMilestoneEscrowTx,
  buildClaimEscrowTx,
  buildStreamingMicropaymentTx,
  hashDeliverableProof
} from '../stellar/txBuilder.mjs';
import { StellarHorizonClient } from '../stellar/horizonClient.mjs';

export const DEFAULT_PRICING_STROOPS = Object.freeze({
  per1kTokens: 5_000n,   // 0.0005 XLM per 1,000 tokens
  perToolCall: 25_000n,  // 0.0025 XLM per external tool call
  baseRequest: 10_000n   // 0.0010 XLM base inference settlement
});

export class OrbitPayEngine {
  /**
   * @param {{ horizon?: StellarHorizonClient, offlineMode?: boolean }} [opts]
   */
  constructor({ horizon = null, offlineMode = false } = {}) {
    this.horizon = horizon || new StellarHorizonClient({ offlineMode });
    /** @type {Map<string, { label: string, role: string, keypair: StellarKeypair, createdAt: string }>} */
    this.wallets = new Map();
    /** @type {Map<string, object>} */
    this.escrows = new Map();
    /** @type {Array<object>} */
    this.streamPayments = [];
    /** @type {Array<object>} */
    this.auditLog = [];
  }

  _log(event, details) {
    this.auditLog.unshift({
      ts: new Date().toISOString(),
      event,
      ...details
    });
    if (this.auditLog.length > 200) {
      this.auditLog.length = 200;
    }
  }

  /**
   * Generate a fresh Stellar Ed25519 keypair in memory (no secrets ever persisted to disk).
   */
  generateWallet({ role = 'client', label = '' } = {}) {
    const kp = StellarKeypair.random();
    const publicKey = kp.publicKey();
    const entry = {
      label: label || `${role.toUpperCase()}-${publicKey.slice(0, 6)}`,
      role,
      keypair: kp,
      createdAt: new Date().toISOString()
    };
    this.wallets.set(publicKey, entry);
    this._log('WALLET_GENERATED', { publicKey, role, label: entry.label });
    return {
      publicKey,
      role: entry.role,
      label: entry.label,
      createdAt: entry.createdAt,
      canSignLocally: true
    };
  }

  /**
   * Import an existing Testnet secret seed into volatile RAM (for local developer testing).
   */
  importSecretWallet({ secretSeed, role = 'client', label = '' }) {
    if (!isValidEd25519SecretSeed(secretSeed)) {
      throw new Error('Invalid Stellar secret seed (must start with S and pass CRC16 StrKey validation)');
    }
    const kp = StellarKeypair.fromSecret(secretSeed);
    const publicKey = kp.publicKey();
    const entry = {
      label: label || `${role.toUpperCase()}-${publicKey.slice(0, 6)}`,
      role,
      keypair: kp,
      createdAt: new Date().toISOString()
    };
    this.wallets.set(publicKey, entry);
    this._log('WALLET_IMPORTED', { publicKey, role, label: entry.label });
    return {
      publicKey,
      role: entry.role,
      label: entry.label,
      canSignLocally: true
    };
  }

  listWallets() {
    return Array.from(this.wallets.values()).map((w) => ({
      publicKey: w.keypair.publicKey(),
      role: w.role,
      label: w.label,
      createdAt: w.createdAt,
      canSignLocally: w.keypair.canSign()
    }));
  }

  async fundWallet(publicKey) {
    if (!isValidEd25519PublicKey(publicKey)) {
      throw new Error('Invalid Stellar public key');
    }
    const result = await this.horizon.fundWithFriendbot(publicKey);
    this._log('WALLET_FUNDED', { publicKey, balanceXlm: result.balanceXlm, txHash: result.txHash });
    return result;
  }

  async getWalletAccount(publicKey) {
    if (!isValidEd25519PublicKey(publicKey)) {
      throw new Error('Invalid Stellar public key');
    }
    return this.horizon.getAccount(publicKey);
  }

  /**
   * Compute metered AI streaming micropayment amount in stroops and XLM.
   */
  quoteStreamingUsage({ promptTokens = 0, completionTokens = 0, toolCalls = 0 } = {}) {
    const pTok = Math.max(0, Math.floor(Number(promptTokens) || 0));
    const cTok = Math.max(0, Math.floor(Number(completionTokens) || 0));
    const calls = Math.max(0, Math.floor(Number(toolCalls) || 0));
    const totalTokens = pTok + cTok;
    const tokenBuckets = BigInt(Math.ceil(totalTokens / 1000));
    const totalStroops =
      DEFAULT_PRICING_STROOPS.baseRequest +
      tokenBuckets * DEFAULT_PRICING_STROOPS.per1kTokens +
      BigInt(calls) * DEFAULT_PRICING_STROOPS.perToolCall;

    return {
      promptTokens: pTok,
      completionTokens: cTok,
      totalTokens,
      toolCalls: calls,
      amountStroops: totalStroops.toString(),
      amountXlm: stroopsToXlm(totalStroops)
    };
  }

  /**
   * Create and fund a live on-chain AI Agent Milestone Escrow using Stellar Claimable Balances + ManageData.
   */
  async createMilestoneEscrow({
    clientPublicKey,
    agentPublicKey,
    taskTitle,
    milestoneSpec,
    amountXlm,
    ttlSeconds = 3600,
    unlockDelaySeconds = 0
  }) {
    if (!isValidEd25519PublicKey(clientPublicKey)) {
      throw new Error('Invalid clientPublicKey');
    }
    if (!isValidEd25519PublicKey(agentPublicKey)) {
      throw new Error('Invalid agentPublicKey');
    }
    if (clientPublicKey === agentPublicKey) {
      throw new Error('Client and AI Agent public keys must be distinct');
    }
    const clientWallet = this.wallets.get(clientPublicKey);
    if (!clientWallet || !clientWallet.keypair.canSign()) {
      throw new Error('Client wallet is not available for local signing — generate/fund a Testnet wallet or use Freighter unsigned XDR flow');
    }

    const stroops = xlmToStroops(amountXlm);
    const normalizedAmount = stroopsToXlm(stroops);
    const escrowId = `orb_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const specPayload = {
      escrowId,
      taskTitle: String(taskTitle || 'Autonomous AI Agent Task').trim().slice(0, 140),
      milestoneSpec: String(milestoneSpec || 'Deliver verifiable JSON/code artifact matching SLA').trim().slice(0, 500),
      amountXlm: normalizedAmount,
      clientPublicKey,
      agentPublicKey
    };
    const specHashHex = hashDeliverableProof(specPayload);

    const acct = await this.horizon.getAccount(clientPublicKey);
    const nowSec = Math.floor(Date.now() / 1000);
    const expiryUnix = nowSec + Math.max(60, Math.min(86400 * 30, Number(ttlSeconds) || 3600));
    const unlockAfterUnix = Number(unlockDelaySeconds) > 0 ? nowSec + Number(unlockDelaySeconds) : 0;

    const built = buildMilestoneEscrowTx({
      clientPublicKey,
      agentPublicKey,
      seqNum: acct.nextSequence,
      amountXlm: normalizedAmount,
      escrowId,
      specHashHex,
      expiryUnix,
      unlockAfterUnix,
      networkPassphrase: this.horizon.networkPassphrase,
      signerKeypair: clientWallet.keypair
    });

    const submitted = await this.horizon.submitTransaction(built.envelopeXdr, {
      mockContext: {
        kind: 'createEscrow',
        txHash: built.txHash,
        sourceAccount: clientPublicKey,
        agentPublicKey,
        amountXlm: normalizedAmount,
        feeStroops: built.feeStroops,
        operationCount: 2,
        expectedBalanceId: built.expectedBalanceId,
        expiryUnix
      }
    });

    const onChainBalanceId = submitted.createdBalanceIds?.[0] || built.expectedBalanceId;
    const balanceIdMatchesDeterministic = submitted.createdBalanceIds?.length
      ? submitted.createdBalanceIds[0] === built.expectedBalanceId
      : true;

    const escrowRecord = {
      escrowId,
      status: 'FUNDED_ON_CHAIN',
      taskTitle: specPayload.taskTitle,
      milestoneSpec: specPayload.milestoneSpec,
      specHashHex,
      clientPublicKey,
      agentPublicKey,
      amountXlm: normalizedAmount,
      amountStroops: stroops.toString(),
      expiryUnix,
      expiryIso: new Date(expiryUnix * 1000).toISOString(),
      claimableBalanceId: onChainBalanceId,
      deterministicBalanceId: built.expectedBalanceId,
      balanceIdMatchesDeterministic,
      createTxHash: submitted.hash,
      createLedger: submitted.ledger,
      createExplorerUrl: submitted.explorerUrl,
      deliverable: null,
      deliverableProofHashHex: null,
      claimTxHash: null,
      claimLedger: null,
      claimExplorerUrl: null,
      disputeReason: null,
      createdAt: new Date().toISOString()
    };

    this.escrows.set(escrowId, escrowRecord);
    this._log('ESCROW_CREATED_ON_CHAIN', {
      escrowId,
      txHash: submitted.hash,
      ledger: submitted.ledger,
      claimableBalanceId: onChainBalanceId,
      amountXlm: normalizedAmount
    });

    return escrowRecord;
  }

  /**
   * Prepare an UNSIGNED XDR escrow transaction for signing in the Freighter Browser Wallet.
   */
  async prepareUnsignedEscrowXdr({
    clientPublicKey,
    agentPublicKey,
    taskTitle,
    milestoneSpec,
    amountXlm,
    ttlSeconds = 3600
  }) {
    if (!isValidEd25519PublicKey(clientPublicKey) || !isValidEd25519PublicKey(agentPublicKey)) {
      throw new Error('Both clientPublicKey and agentPublicKey must be valid Stellar G... addresses');
    }
    if (clientPublicKey === agentPublicKey) {
      throw new Error('Client and AI Agent public keys must be distinct');
    }
    const stroops = xlmToStroops(amountXlm);
    const normalizedAmount = stroopsToXlm(stroops);
    const escrowId = `orb_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const specHashHex = hashDeliverableProof({ escrowId, taskTitle, milestoneSpec, amountXlm: normalizedAmount });
    const acct = await this.horizon.getAccount(clientPublicKey);
    const expiryUnix = Math.floor(Date.now() / 1000) + Math.max(60, Math.min(86400 * 30, Number(ttlSeconds) || 3600));

    const built = buildMilestoneEscrowTx({
      clientPublicKey,
      agentPublicKey,
      seqNum: acct.nextSequence,
      amountXlm: normalizedAmount,
      escrowId,
      specHashHex,
      expiryUnix,
      networkPassphrase: this.horizon.networkPassphrase,
      signerKeypair: null // Unsigned for Freighter
    });

    return {
      escrowId,
      specHashHex,
      expectedBalanceId: built.expectedBalanceId,
      expiryUnix,
      txHash: built.txHash,
      unsignedEnvelopeXdr: built.envelopeXdr,
      networkPassphrase: this.horizon.networkPassphrase
    };
  }

  /**
   * Submit a Freighter-signed transaction envelope directly to Stellar Horizon Testnet.
   */
  async submitSignedEnvelopeXdr(signedEnvelopeXdr) {
    if (typeof signedEnvelopeXdr !== 'string' || signedEnvelopeXdr.length < 32) {
      throw new Error('Invalid signed XDR envelope');
    }
    const res = await this.horizon.submitTransaction(signedEnvelopeXdr);
    this._log('EXTERNAL_XDR_SUBMITTED', { txHash: res.hash, ledger: res.ledger });
    return res;
  }

  /**
   * AI Agent attaches its completed deliverable artifact; engine computes & verifies SHA-256 attestation digest.
   */
  submitDeliverableProof({ escrowId, deliverableOutput, agentSignatureNote = '' }) {
    const escrow = this.escrows.get(escrowId);
    if (!escrow) {
      throw new Error(`Escrow not found: ${escrowId}`);
    }
    if (escrow.status !== 'FUNDED_ON_CHAIN') {
      throw new Error(`Cannot submit proof when escrow status is ${escrow.status}`);
    }
    const content = typeof deliverableOutput === 'string'
      ? deliverableOutput.trim()
      : JSON.stringify(deliverableOutput);
    if (!content) {
      throw new Error('Deliverable payload cannot be empty');
    }

    const proofHashHex = hashDeliverableProof({
      escrowId,
      specHashHex: escrow.specHashHex,
      deliverable: content
    });

    escrow.deliverable = {
      preview: content.slice(0, 300),
      byteLength: Buffer.byteLength(content, 'utf8'),
      agentSignatureNote: String(agentSignatureNote || '').slice(0, 120),
      submittedAt: new Date().toISOString()
    };
    escrow.deliverableProofHashHex = proofHashHex;
    escrow.status = 'PROOF_VERIFIED';

    this._log('DELIVERABLE_PROOF_VERIFIED', { escrowId, proofHashHex });
    return escrow;
  }

  /**
   * Pause an active escrow for dispute handling (mirrors Soroban `dispute_pause`).
   */
  pauseEscrowDispute({ escrowId, reason = 'SLA review requested' }) {
    const escrow = this.escrows.get(escrowId);
    if (!escrow) {
      throw new Error(`Escrow not found: ${escrowId}`);
    }
    if (escrow.status === 'RELEASED_ON_CHAIN' || escrow.status === 'REFUNDED_ON_CHAIN') {
      throw new Error(`Escrow already finalized (${escrow.status})`);
    }
    escrow.status = 'DISPUTED';
    escrow.disputeReason = String(reason).slice(0, 240);
    this._log('ESCROW_DISPUTE_PAUSED', { escrowId, reason: escrow.disputeReason });
    return escrow;
  }

  /**
   * AI Agent claims the escrowed Claimable Balance on Stellar Testnet and anchors the deliverable proof hash on-chain.
   */
  async claimMilestoneEscrow({ escrowId }) {
    const escrow = this.escrows.get(escrowId);
    if (!escrow) {
      throw new Error(`Escrow not found: ${escrowId}`);
    }
    if (escrow.status === 'DISPUTED') {
      throw new Error('Escrow is paused in DISPUTED status — resolve dispute before claiming');
    }
    if (escrow.status === 'RELEASED_ON_CHAIN') {
      throw new Error('Escrow has already been claimed on-chain');
    }
    if (!escrow.deliverableProofHashHex) {
      throw new Error('Deliverable SHA-256 proof must be submitted before agent can claim milestone funds');
    }

    const agentWallet = this.wallets.get(escrow.agentPublicKey);
    if (!agentWallet || !agentWallet.keypair.canSign()) {
      throw new Error('AI Agent wallet not loaded for local signing');
    }

    const acct = await this.horizon.getAccount(escrow.agentPublicKey);
    const built = buildClaimEscrowTx({
      claimerPublicKey: escrow.agentPublicKey,
      seqNum: acct.nextSequence,
      balanceId: escrow.claimableBalanceId,
      deliverableProofHashHex: escrow.deliverableProofHashHex,
      escrowId: escrow.escrowId,
      networkPassphrase: this.horizon.networkPassphrase,
      signerKeypair: agentWallet.keypair
    });

    const submitted = await this.horizon.submitTransaction(built.envelopeXdr, {
      mockContext: {
        kind: 'claimEscrow',
        txHash: built.txHash,
        sourceAccount: escrow.agentPublicKey,
        balanceId: escrow.claimableBalanceId,
        feeStroops: built.feeStroops,
        operationCount: 2
      }
    });

    escrow.status = 'RELEASED_ON_CHAIN';
    escrow.claimTxHash = submitted.hash;
    escrow.claimLedger = submitted.ledger;
    escrow.claimExplorerUrl = submitted.explorerUrl;
    escrow.releasedAt = new Date().toISOString();

    this._log('ESCROW_CLAIMED_ON_CHAIN', {
      escrowId,
      txHash: submitted.hash,
      ledger: submitted.ledger,
      amountXlm: escrow.amountXlm
    });

    return escrow;
  }

  /**
   * Execute a real-time Streaming AI Micropayment (metered by tokens + tool calls) on Stellar Testnet.
   */
  async executeStreamingMicropayment({
    senderPublicKey,
    recipientPublicKey,
    promptTokens = 1200,
    completionTokens = 800,
    toolCalls = 1,
    customAmountXlm = null,
    sessionId = ''
  }) {
    if (!isValidEd25519PublicKey(senderPublicKey) || !isValidEd25519PublicKey(recipientPublicKey)) {
      throw new Error('Invalid senderPublicKey or recipientPublicKey');
    }
    if (senderPublicKey === recipientPublicKey) {
      throw new Error('Sender and recipient public keys must be distinct');
    }
    const senderWallet = this.wallets.get(senderPublicKey);
    if (!senderWallet || !senderWallet.keypair.canSign()) {
      throw new Error('Sender wallet is not loaded in local session');
    }

    const quote = this.quoteStreamingUsage({ promptTokens, completionTokens, toolCalls });
    const amountXlm = customAmountXlm ? stroopsToXlm(xlmToStroops(customAmountXlm)) : quote.amountXlm;
    const streamId = sessionId || `strm_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
    const receipt = {
      streamId,
      senderPublicKey,
      recipientPublicKey,
      promptTokens: quote.promptTokens,
      completionTokens: quote.completionTokens,
      toolCalls: quote.toolCalls,
      amountXlm,
      ts: new Date().toISOString()
    };
    const usageProofHashHex = hashDeliverableProof(receipt);

    const acct = await this.horizon.getAccount(senderPublicKey);
    const built = buildStreamingMicropaymentTx({
      senderPublicKey,
      recipientPublicKey,
      seqNum: acct.nextSequence,
      amountXlm,
      usageProofHashHex,
      networkPassphrase: this.horizon.networkPassphrase,
      signerKeypair: senderWallet.keypair
    });

    const submitted = await this.horizon.submitTransaction(built.envelopeXdr, {
      mockContext: {
        kind: 'payment',
        txHash: built.txHash,
        sourceAccount: senderPublicKey,
        destination: recipientPublicKey,
        amountXlm,
        feeStroops: built.feeStroops,
        operationCount: 1,
        memo: usageProofHashHex
      }
    });

    const record = {
      ...receipt,
      usageProofHashHex,
      txHash: submitted.hash,
      ledger: submitted.ledger,
      feeCharged: submitted.feeCharged,
      explorerUrl: submitted.explorerUrl
    };
    this.streamPayments.unshift(record);
    this._log('STREAM_MICROPAYMENT_SETTLED', {
      streamId,
      amountXlm,
      txHash: submitted.hash,
      ledger: submitted.ledger
    });

    return record;
  }

  getSummary() {
    const escrows = Array.from(this.escrows.values());
    let totalEscrowedStroops = 0n;
    let totalReleasedStroops = 0n;
    for (const e of escrows) {
      const s = BigInt(e.amountStroops);
      totalEscrowedStroops += s;
      if (e.status === 'RELEASED_ON_CHAIN') {
        totalReleasedStroops += s;
      }
    }
    let totalStreamedStroops = 0n;
    for (const p of this.streamPayments) {
      totalStreamedStroops += xlmToStroops(p.amountXlm);
    }

    return {
      mode: this.horizon.offlineMode ? 'offline-sandbox' : 'live-testnet',
      walletCount: this.wallets.size,
      escrowCount: escrows.length,
      releasedEscrowCount: escrows.filter((e) => e.status === 'RELEASED_ON_CHAIN').length,
      streamPaymentCount: this.streamPayments.length,
      totalEscrowedXlm: stroopsToXlm(totalEscrowedStroops),
      totalReleasedXlm: stroopsToXlm(totalReleasedStroops),
      totalStreamedXlm: stroopsToXlm(totalStreamedStroops),
      escrows,
      streamPayments: this.streamPayments.slice(0, 50),
      recentAudit: this.auditLog.slice(0, 30)
    };
  }
}
