/**
 * Stellar Horizon Testnet, Friendbot & Soroban RPC Client
 * Includes a deterministic offline mock adapter (`offlineMode: true`) for fast zero-network unit testing.
 */

import crypto from 'node:crypto';
import { STROOPS_PER_XLM, stroopsToXlm, xlmToStroops } from './xdr.mjs';
import { TESTNET_NETWORK_PASSPHRASE } from './txBuilder.mjs';

export const DEFAULT_HORIZON_URL = 'https://horizon-testnet.stellar.org';
export const DEFAULT_FRIENDBOT_URL = 'https://friendbot.stellar.org';
export const DEFAULT_SOROBAN_RPC_URL = 'https://soroban-testnet.stellar.org';

export function stellarExpertTxUrl(txHash, network = 'testnet') {
  return `https://stellar.expert/explorer/${network}/tx/${txHash}`;
}

export function stellarExpertAccountUrl(publicKey, network = 'testnet') {
  return `https://stellar.expert/explorer/${network}/account/${publicKey}`;
}

export class StellarHorizonClient {
  constructor({
    horizonUrl = DEFAULT_HORIZON_URL,
    friendbotUrl = DEFAULT_FRIENDBOT_URL,
    sorobanRpcUrl = DEFAULT_SOROBAN_RPC_URL,
    networkPassphrase = TESTNET_NETWORK_PASSPHRASE,
    offlineMode = false,
    timeoutMs = 20000
  } = {}) {
    this.horizonUrl = horizonUrl.replace(/\/+$/, '');
    this.friendbotUrl = friendbotUrl.replace(/\/+$/, '');
    this.sorobanRpcUrl = sorobanRpcUrl.replace(/\/+$/, '');
    this.networkPassphrase = networkPassphrase;
    this.offlineMode = Boolean(offlineMode);
    this.timeoutMs = timeoutMs;

    // Deterministic offline state store (only used when offlineMode === true)
    this._mockLedger = 6450000;
    this._mockAccounts = new Map();
    this._mockTransactions = new Map();
    this._mockClaimableBalances = new Map();
  }

  async _fetchJson(url, options = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(url, { ...options, signal: controller.signal });
      const text = await res.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = { raw: text };
      }
      if (!res.ok) {
        const resultCodes = json?.extras?.result_codes ? ` (${JSON.stringify(json.extras.result_codes)})` : '';
        const err = new Error(`Horizon HTTP ${res.status}: ${json?.detail || json?.title || text.slice(0, 200)}${resultCodes}`);
        err.status = res.status;
        err.body = json;
        throw err;
      }
      return json;
    } finally {
      clearTimeout(timer);
    }
  }

  async getNetworkStatus() {
    if (this.offlineMode) {
      return {
        mode: 'offline-sandbox',
        horizon: {
          ok: true,
          horizonVersion: '30.0.0-sandbox',
          coreLatestLedger: this._mockLedger,
          networkPassphrase: this.networkPassphrase
        },
        sorobanRpc: {
          ok: true,
          status: 'healthy',
          latestLedger: this._mockLedger
        }
      };
    }

    const [horizonRes, sorobanRes] = await Promise.allSettled([
      this._fetchJson(`${this.horizonUrl}/`),
      this._fetchJson(this.sorobanRpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getHealth' })
      })
    ]);

    return {
      mode: 'live-testnet',
      horizon: horizonRes.status === 'fulfilled'
        ? {
            ok: true,
            horizonVersion: horizonRes.value.horizon_version,
            coreLatestLedger: horizonRes.value.core_latest_ledger,
            networkPassphrase: horizonRes.value.network_passphrase
          }
        : { ok: false, error: horizonRes.reason?.message || 'Horizon unreachable' },
      sorobanRpc: sorobanRes.status === 'fulfilled' && sorobanRes.value?.result
        ? {
            ok: true,
            status: sorobanRes.value.result.status,
            latestLedger: sorobanRes.value.result.latestLedger
          }
        : { ok: false, error: sorobanRes.reason?.message || 'Soroban RPC unreachable' }
    };
  }

  async fundWithFriendbot(publicKey) {
    if (this.offlineMode) {
      this._mockLedger += 1;
      const existing = this._mockAccounts.get(publicKey);
      const balanceStroops = existing ? existing.balanceStroops : 10000n * STROOPS_PER_XLM;
      const sequence = existing ? existing.sequence : BigInt(this._mockLedger) * 4294967296n;
      this._mockAccounts.set(publicKey, {
        id: publicKey,
        sequence,
        balanceStroops,
        data: existing?.data || {}
      });
      const fakeHash = crypto.createHash('sha256').update(`friendbot:${publicKey}:${this._mockLedger}`).digest('hex');
      const txRec = {
        hash: fakeHash,
        ledger: this._mockLedger,
        successful: true,
        source_account: 'GAIH3ULLFQ4DGSECF2AR555KZ4KNDGEKN4AFI4SU2M7B43MGK3QJZNSR',
        created_at: new Date().toISOString()
      };
      this._mockTransactions.set(fakeHash, txRec);
      return {
        funded: true,
        alreadyFunded: Boolean(existing),
        publicKey,
        txHash: fakeHash,
        ledger: this._mockLedger,
        balanceXlm: stroopsToXlm(balanceStroops),
        explorerUrl: stellarExpertAccountUrl(publicKey)
      };
    }

    try {
      const data = await this._fetchJson(`${this.friendbotUrl}/?addr=${encodeURIComponent(publicKey)}`);
      const acct = await this.getAccount(publicKey);
      return {
        funded: true,
        alreadyFunded: false,
        publicKey,
        txHash: data.hash,
        ledger: data.ledger,
        balanceXlm: acct.balanceXlm,
        explorerUrl: stellarExpertTxUrl(data.hash)
      };
    } catch (err) {
      // If account already exists on Testnet, Friendbot returns 400 "createAccountAlreadyExist"
      if (err.status === 400 && JSON.stringify(err.body || '').includes('createAccountAlreadyExist')) {
        const acct = await this.getAccount(publicKey);
        return {
          funded: true,
          alreadyFunded: true,
          publicKey,
          txHash: null,
          ledger: null,
          balanceXlm: acct.balanceXlm,
          explorerUrl: stellarExpertAccountUrl(publicKey)
        };
      }
      throw err;
    }
  }

  async getAccount(publicKey) {
    if (this.offlineMode) {
      const acct = this._mockAccounts.get(publicKey);
      if (!acct) {
        const err = new Error(`Mock account not found: ${publicKey}`);
        err.status = 404;
        throw err;
      }
      return {
        publicKey: acct.id,
        sequence: acct.sequence.toString(),
        nextSequence: (acct.sequence + 1n).toString(),
        balanceXlm: stroopsToXlm(acct.balanceStroops),
        data: { ...acct.data },
        explorerUrl: stellarExpertAccountUrl(publicKey)
      };
    }

    const data = await this._fetchJson(`${this.horizonUrl}/accounts/${encodeURIComponent(publicKey)}`);
    const nativeBal = (data.balances || []).find((b) => b.asset_type === 'native');
    const seq = BigInt(data.sequence);
    return {
      publicKey: data.account_id,
      sequence: seq.toString(),
      nextSequence: (seq + 1n).toString(),
      balanceXlm: nativeBal ? nativeBal.balance : '0.0000000',
      subentryCount: data.subentry_count || 0,
      data: data.data || {},
      explorerUrl: stellarExpertAccountUrl(publicKey)
    };
  }

  /**
   * Submit a signed base64 XDR TransactionEnvelope to Horizon Testnet (or offline mock).
   * @param {string} envelopeXdr
   * @param {{ mockContext?: object }} [opts]
   */
  async submitTransaction(envelopeXdr, opts = {}) {
    if (this.offlineMode) {
      return this._submitMockTransaction(envelopeXdr, opts.mockContext || {});
    }

    const body = new URLSearchParams({ tx: envelopeXdr }).toString();
    const res = await this._fetchJson(`${this.horizonUrl}/transactions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body
    });

    // Fetch effects to reliably extract on-chain ClaimableBalanceID if created
    let createdBalanceIds = [];
    try {
      const effects = await this._fetchJson(`${this.horizonUrl}/transactions/${res.hash}/effects?limit=20`);
      createdBalanceIds = (effects?._embedded?.records || [])
        .filter((e) => e.type === 'claimable_balance_created' && e.balance_id)
        .map((e) => e.balance_id);
    } catch {
      // Non-fatal; caller also computes deterministic balance ID
    }

    return {
      successful: Boolean(res.successful),
      hash: res.hash,
      ledger: res.ledger,
      createdAt: res.created_at,
      feeCharged: res.fee_charged,
      operationCount: res.operation_count,
      createdBalanceIds,
      explorerUrl: stellarExpertTxUrl(res.hash)
    };
  }

  _submitMockTransaction(envelopeXdr, ctx) {
    this._mockLedger += 1;
    const txHash = ctx.txHash || crypto.createHash('sha256').update(envelopeXdr).digest('hex');
    const sourceAcct = ctx.sourceAccount ? this._mockAccounts.get(ctx.sourceAccount) : null;
    if (sourceAcct) {
      sourceAcct.sequence += 1n;
      sourceAcct.balanceStroops -= BigInt(ctx.feeStroops || 1000);
    }

    const createdBalanceIds = [];
    if (ctx.kind === 'createEscrow') {
      const amtStroops = xlmToStroops(ctx.amountXlm);
      if (sourceAcct) {
        if (sourceAcct.balanceStroops < amtStroops) {
          throw new Error('Insufficient mock XLM balance');
        }
        sourceAcct.balanceStroops -= amtStroops;
      }
      if (ctx.expectedBalanceId) {
        this._mockClaimableBalances.set(ctx.expectedBalanceId, {
          id: ctx.expectedBalanceId,
          amountStroops: amtStroops,
          amountXlm: String(ctx.amountXlm),
          sponsor: ctx.sourceAccount,
          agentPublicKey: ctx.agentPublicKey,
          expiryUnix: ctx.expiryUnix,
          claimed: false
        });
        createdBalanceIds.push(ctx.expectedBalanceId);
      }
    } else if (ctx.kind === 'claimEscrow') {
      const cb = this._mockClaimableBalances.get(ctx.balanceId);
      if (!cb || cb.claimed) {
        throw new Error(`Mock claimable balance unavailable or already claimed: ${ctx.balanceId}`);
      }
      cb.claimed = true;
      if (sourceAcct) {
        sourceAcct.balanceStroops += cb.amountStroops;
      }
    } else if (ctx.kind === 'payment') {
      const amtStroops = xlmToStroops(ctx.amountXlm);
      if (sourceAcct) {
        if (sourceAcct.balanceStroops < amtStroops) {
          throw new Error('Insufficient mock XLM balance');
        }
        sourceAcct.balanceStroops -= amtStroops;
      }
      const destAcct = ctx.destination ? this._mockAccounts.get(ctx.destination) : null;
      if (destAcct) {
        destAcct.balanceStroops += amtStroops;
      }
    }

    const record = {
      hash: txHash,
      ledger: this._mockLedger,
      successful: true,
      created_at: new Date().toISOString(),
      source_account: ctx.sourceAccount || null,
      fee_charged: String(ctx.feeStroops || 1000),
      operation_count: ctx.operationCount || 1,
      memo: ctx.memo || null,
      envelope_xdr: envelopeXdr
    };
    this._mockTransactions.set(txHash, record);

    return {
      successful: true,
      hash: txHash,
      ledger: this._mockLedger,
      createdAt: record.created_at,
      feeCharged: record.fee_charged,
      operationCount: record.operation_count,
      createdBalanceIds,
      explorerUrl: stellarExpertTxUrl(txHash)
    };
  }

  async getTransaction(txHash) {
    if (this.offlineMode) {
      const rec = this._mockTransactions.get(txHash);
      if (!rec) {
        const err = new Error(`Mock transaction not found: ${txHash}`);
        err.status = 404;
        throw err;
      }
      return {
        found: true,
        successful: rec.successful,
        hash: rec.hash,
        ledger: rec.ledger,
        createdAt: rec.created_at,
        sourceAccount: rec.source_account,
        feeCharged: rec.fee_charged,
        operationCount: rec.operation_count,
        explorerUrl: stellarExpertTxUrl(rec.hash)
      };
    }

    const rec = await this._fetchJson(`${this.horizonUrl}/transactions/${encodeURIComponent(txHash)}`);
    const ops = await this._fetchJson(`${this.horizonUrl}/transactions/${encodeURIComponent(txHash)}/operations?limit=20`);
    return {
      found: true,
      successful: Boolean(rec.successful),
      hash: rec.hash,
      ledger: rec.ledger,
      createdAt: rec.created_at,
      sourceAccount: rec.source_account,
      feeCharged: rec.fee_charged,
      operationCount: rec.operation_count,
      memoType: rec.memo_type,
      memo: rec.memo || null,
      operations: (ops?._embedded?.records || []).map((o) => ({
        id: o.id,
        type: o.type,
        amount: o.amount || null,
        from: o.from || o.sponsor || o.claimant || o.source_account || null,
        to: o.to || null,
        balanceId: o.balance_id || null,
        name: o.name || null
      })),
      explorerUrl: stellarExpertTxUrl(rec.hash)
    };
  }

  async listClaimableBalances(claimantPublicKey) {
    if (this.offlineMode) {
      const out = [];
      for (const cb of this._mockClaimableBalances.values()) {
        if (!cb.claimed && (cb.agentPublicKey === claimantPublicKey || cb.sponsor === claimantPublicKey)) {
          out.push({
            id: cb.id,
            amount: cb.amountXlm,
            asset: 'native',
            sponsor: cb.sponsor
          });
        }
      }
      return out;
    }

    const res = await this._fetchJson(
      `${this.horizonUrl}/claimable_balances?claimant=${encodeURIComponent(claimantPublicKey)}&limit=20`
    );
    return (res?._embedded?.records || []).map((r) => ({
      id: r.id,
      amount: r.amount,
      asset: r.asset,
      sponsor: r.sponsor,
      claimants: r.claimants
    }));
  }
}
