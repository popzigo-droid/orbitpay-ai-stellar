/**
 * OrbitPay AI — Reproducible Live Stellar Testnet End-to-End Verification Script ($0 Cost)
 *
 * Executes 3 REAL cryptographic transactions on the public Stellar Testnet:
 *   1. Generates fresh ephemeral Client & AI Agent Ed25519 keypairs (secrets stay in RAM, NEVER saved).
 *   2. Funds both accounts with free Testnet XLM via public Friendbot (https://friendbot.stellar.org).
 *   3. TX #1 — Creates an on-chain Milestone Escrow (CreateClaimableBalance + ManageData spec hash + MEMO_HASH).
 *      Verifies deterministic ClaimableBalanceID === Horizon on-chain effect balance_id!
 *   4. TX #2 — AI Agent submits SHA-256 deliverable proof and claims the escrowed XLM (ClaimClaimableBalance + ManageData proof hash).
 *   5. TX #3 — Client streams a metered per-token/per-tool-call AI micropayment (Payment + MEMO_HASH receipt).
 *   6. Independently re-fetches all 3 transactions from Horizon Testnet and writes public proof JSON to docs/LIVE_TESTNET_PROOF.json.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OrbitPayEngine } from '../src/engine/orbitEngine.mjs';
import { StellarHorizonClient } from '../src/stellar/horizonClient.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROOF_OUT = path.resolve(__dirname, '..', 'docs', 'LIVE_TESTNET_PROOF.json');

async function main() {
  console.log('=== OrbitPay AI — Live Stellar Testnet E2E Verification ===');
  const horizon = new StellarHorizonClient({ offlineMode: false });
  const engine = new OrbitPayEngine({ horizon });

  const netStatus = await horizon.getNetworkStatus();
  if (!netStatus.horizon?.ok) {
    throw new Error(`Horizon Testnet unreachable: ${netStatus.horizon?.error}`);
  }
  console.log(`[OK] Horizon Testnet ${netStatus.horizon.horizonVersion} | Latest Ledger #${netStatus.horizon.coreLatestLedger}`);
  if (netStatus.sorobanRpc?.ok) {
    console.log(`[OK] Soroban RPC Testnet healthy | Latest Ledger #${netStatus.sorobanRpc.latestLedger}`);
  }

  // 1. Ephemeral keypairs (in memory only — zero secrets persisted)
  const client = engine.generateWallet({ role: 'client', label: 'OrbitPay-Demo-Client' });
  const agent = engine.generateWallet({ role: 'agent', label: 'OrbitPay-Demo-AI-Agent' });
  console.log(`[1/6] Client Public Key: ${client.publicKey}`);
  console.log(`[1/6] Agent  Public Key: ${agent.publicKey}`);

  // 2. Fund both via free public Stellar Friendbot
  console.log('[2/6] Funding Client & AI Agent via Stellar Testnet Friendbot ($0)...');
  const [clientFund, agentFund] = await Promise.all([
    engine.fundWallet(client.publicKey),
    engine.fundWallet(agent.publicKey)
  ]);
  console.log(`[OK] Client funded: ${clientFund.balanceXlm} XLM | Agent funded: ${agentFund.balanceXlm} XLM`);

  // 3. TX #1 — Create Milestone Escrow (Claimable Balance + ManageData spec anchor)
  console.log('[3/6] Broadcasting TX #1: Milestone Escrow (CreateClaimableBalance + ManageData)...');
  const escrow = await engine.createMilestoneEscrow({
    clientPublicKey: client.publicKey,
    agentPublicKey: agent.publicKey,
    taskTitle: 'Autonomous Smart-Contract & API Audit Milestone #1',
    milestoneSpec: 'Verify deterministic XDR signing, zero critical findings, and SHA-256 receipt anchoring.',
    amountXlm: '25.5',
    ttlSeconds: 3600
  });
  console.log(`[OK] TX #1 Confirmed! Hash: ${escrow.createTxHash} | Ledger #${escrow.createLedger}`);
  console.log(`[OK] ClaimableBalanceID: ${escrow.claimableBalanceId} (Deterministic match: ${escrow.balanceIdMatchesDeterministic})`);

  // 4. TX #2 — AI Agent submits SHA-256 deliverable proof and claims Milestone Escrow on-chain
  console.log('[4/6] Submitting AI deliverable proof & broadcasting TX #2: Agent Claim (ClaimClaimableBalance + ManageData)...');
  engine.submitDeliverableProof({
    escrowId: escrow.escrowId,
    deliverableOutput: JSON.stringify({
      deliverable: 'orbitpay-audit-report-v1',
      findingsCritical: 0,
      testsPassed: 24,
      verifiedAt: new Date().toISOString()
    }),
    agentSignatureNote: 'OrbitPay Autonomous Audit Agent'
  });
  const claimed = await engine.claimMilestoneEscrow({ escrowId: escrow.escrowId });
  console.log(`[OK] TX #2 Confirmed! Hash: ${claimed.claimTxHash} | Ledger #${claimed.claimLedger}`);

  // 5. TX #3 — Metered Streaming AI Micropayment (Payment + MEMO_HASH)
  console.log('[5/6] Broadcasting TX #3: Streaming AI Micropayment (Payment + MEMO_HASH)...');
  const stream = await engine.executeStreamingMicropayment({
    senderPublicKey: client.publicKey,
    recipientPublicKey: agent.publicKey,
    promptTokens: 3200,
    completionTokens: 1800,
    toolCalls: 4
  });
  console.log(`[OK] TX #3 Confirmed! Amount: ${stream.amountXlm} XLM | Hash: ${stream.txHash} | Ledger #${stream.ledger}`);

  // 6. Independent Horizon re-verification & balance check
  console.log('[6/6] Re-verifying all 3 transactions independently against Horizon Testnet...');
  const [tx1Check, tx2Check, tx3Check, finalClientAcct, finalAgentAcct] = await Promise.all([
    horizon.getTransaction(escrow.createTxHash),
    horizon.getTransaction(claimed.claimTxHash),
    horizon.getTransaction(stream.txHash),
    horizon.getAccount(client.publicKey),
    horizon.getAccount(agent.publicKey)
  ]);

  if (!tx1Check.successful || !tx2Check.successful || !tx3Check.successful) {
    throw new Error('One or more Testnet transactions did not verify as successful');
  }

  const proofArtifact = {
    schema: 'orbitpay-stellar-testnet-proof-v1',
    verifiedAt: new Date().toISOString(),
    network: {
      name: 'Stellar Testnet',
      passphrase: horizon.networkPassphrase,
      horizonUrl: horizon.horizonUrl,
      horizonVersion: netStatus.horizon.horizonVersion,
      sorobanRpcUrl: horizon.sorobanRpcUrl,
      sorobanLatestLedger: netStatus.sorobanRpc?.latestLedger || null
    },
    accounts: {
      note: 'Public Testnet addresses only — no secret seeds are ever written to disk.',
      clientPublicKey: client.publicKey,
      clientFinalBalanceXlm: finalClientAcct.balanceXlm,
      clientExplorerUrl: finalClientAcct.explorerUrl,
      agentPublicKey: agent.publicKey,
      agentFinalBalanceXlm: finalAgentAcct.balanceXlm,
      agentExplorerUrl: finalAgentAcct.explorerUrl
    },
    escrowVerification: {
      escrowId: escrow.escrowId,
      amountXlm: escrow.amountXlm,
      claimableBalanceId: escrow.claimableBalanceId,
      deterministicBalanceIdMatch: escrow.balanceIdMatchesDeterministic,
      specHashHex: escrow.specHashHex,
      deliverableProofHashHex: claimed.deliverableProofHashHex
    },
    transactions: {
      createEscrow: {
        hash: tx1Check.hash,
        ledger: tx1Check.ledger,
        successful: tx1Check.successful,
        operationCount: tx1Check.operationCount,
        operations: tx1Check.operations,
        explorerUrl: tx1Check.explorerUrl
      },
      claimEscrow: {
        hash: tx2Check.hash,
        ledger: tx2Check.ledger,
        successful: tx2Check.successful,
        operationCount: tx2Check.operationCount,
        operations: tx2Check.operations,
        explorerUrl: tx2Check.explorerUrl
      },
      streamingMicropayment: {
        hash: tx3Check.hash,
        ledger: tx3Check.ledger,
        successful: tx3Check.successful,
        amountXlm: stream.amountXlm,
        usageProofHashHex: stream.usageProofHashHex,
        operationCount: tx3Check.operationCount,
        operations: tx3Check.operations,
        explorerUrl: tx3Check.explorerUrl
      }
    }
  };

  await fs.mkdir(path.dirname(PROOF_OUT), { recursive: true });
  await fs.writeFile(PROOF_OUT, JSON.stringify(proofArtifact, null, 2) + '\n', 'utf8');

  console.log(`\n[SUCCESS] All 3 live Stellar Testnet transactions verified! Proof saved to ${PROOF_OUT}`);
  console.log(`  Client final balance: ${finalClientAcct.balanceXlm} XLM`);
  console.log(`  Agent  final balance: ${finalAgentAcct.balanceXlm} XLM`);
  console.log(`  TX1 (Create Escrow): ${tx1Check.explorerUrl}`);
  console.log(`  TX2 (Claim Escrow) : ${tx2Check.explorerUrl}`);
  console.log(`  TX3 (Stream Pay)   : ${tx3Check.explorerUrl}`);
}

main().catch((err) => {
  console.error('[ERROR]', err);
  process.exit(1);
});
