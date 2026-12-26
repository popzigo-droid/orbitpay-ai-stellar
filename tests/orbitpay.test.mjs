/**
 * OrbitPay AI — Comprehensive Unit & Integration Test Suite (28 Tests)
 * Uses Node.js built-in `node:test` and `node:assert/strict` (zero external dependencies).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  crc16xmodem,
  base32Encode,
  base32Decode,
  encodeEd25519PublicKey,
  StellarKeypair,
  isValidEd25519PublicKey,
  isValidEd25519SecretSeed
} from '../src/stellar/strkey.mjs';

import {
  xlmToStroops,
  stroopsToXlm,
  XdrWriter,
  encodeClaimPredicate,
  encodeTransactionV1
} from '../src/stellar/xdr.mjs';

import {
  TESTNET_NETWORK_PASSPHRASE,
  PUBLIC_NETWORK_PASSPHRASE,
  getNetworkId,
  computeClaimableBalanceId,
  hashDeliverableProof,
  buildMilestoneEscrowTx,
  buildClaimEscrowTx,
  buildStreamingMicropaymentTx
} from '../src/stellar/txBuilder.mjs';

import { StellarHorizonClient } from '../src/stellar/horizonClient.mjs';
import { OrbitPayEngine } from '../src/engine/orbitEngine.mjs';
import { createAppServer } from '../src/server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

// --- 1. Cryptography & Stellar StrKey Tests ---

test('01. CRC16-XModem matches known RFC test vector "123456789"', () => {
  const crc = crc16xmodem(Buffer.from('123456789', 'ascii'));
  assert.equal(crc, 0x31c3);
});

test('02. Base32 round-trip encodes and decodes arbitrary 35-byte StrKey buffer', () => {
  const input = Buffer.from('30a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f901234', 'hex');
  const encoded = base32Encode(input);
  assert.equal(encoded.length, 56);
  const decoded = base32Decode(encoded);
  assert.deepEqual(decoded, input);
});

test('03. StellarKeypair generates valid 56-char G... public key and S... secret seed', () => {
  const kp = StellarKeypair.random();
  assert.equal(isValidEd25519PublicKey(kp.publicKey()), true);
  assert.equal(isValidEd25519SecretSeed(kp.secret()), true);
  assert.equal(kp.canSign(), true);
  assert.equal(kp.signatureHint().length, 4);
});

test('04. StellarKeypair deterministic derivation matches official Stellar Genesis & SEP-23 vectors', () => {
  // Official SEP-23 zero public key vector
  assert.equal(
    encodeEd25519PublicKey(Buffer.alloc(32, 0)),
    'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'
  );
  // Official Stellar Public Network Master/Genesis keypair: raw seed = SHA256(PUBLIC_NETWORK_PASSPHRASE)
  const masterSeed = getNetworkId(PUBLIC_NETWORK_PASSPHRASE);
  const masterKp = StellarKeypair.fromRawEd25519Seed(masterSeed);
  const roundTrip = StellarKeypair.fromSecret(masterKp.secret());
  assert.equal(masterKp.publicKey(), 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7');
  assert.equal(roundTrip.publicKey(), masterKp.publicKey());
});

test('05. StrKey validation rejects corrupted checksum and lowercase keys', () => {
  const kp = StellarKeypair.random();
  const tampered = kp.publicKey().slice(0, -1) + (kp.publicKey().endsWith('A') ? 'B' : 'A');
  assert.equal(isValidEd25519PublicKey(tampered), false);
  assert.equal(isValidEd25519PublicKey(kp.publicKey().toLowerCase()), false);
  assert.equal(isValidEd25519SecretSeed('INVALID_KEY'), false);
});

test('06. Ed25519 sign and verify works on 32-byte transaction hashes and rejects tampered messages', () => {
  const kp = StellarKeypair.random();
  const payload = getNetworkId(TESTNET_NETWORK_PASSPHRASE);
  const sig = kp.sign(payload);
  assert.equal(sig.length, 64);
  assert.equal(kp.verify(payload, sig), true);

  const altered = Buffer.from(payload);
  altered[0] ^= 0xff;
  assert.equal(kp.verify(altered, sig), false);
});

// --- 2. XDR Encoding & Transaction Builder Tests ---

test('07. xlmToStroops and stroopsToXlm preserve exact 7-decimal precision without floating-point drift', () => {
  assert.equal(xlmToStroops('1'), 10_000_000n);
  assert.equal(xlmToStroops('0.0000001'), 1n);
  assert.equal(xlmToStroops('25.1234567'), 251_234_567n);
  assert.equal(stroopsToXlm(251_234_567n), '25.1234567');
  assert.equal(stroopsToXlm(10_000_000n), '1.0');
  assert.throws(() => xlmToStroops('0'));
  assert.throws(() => xlmToStroops('-5'));
  assert.throws(() => xlmToStroops('1.12345678'));
});

test('08. XdrWriter aligns variable opaque payloads to 4-byte RFC 4506 boundaries', () => {
  const w = new XdrWriter();
  w.writeString('abc'); // 4-byte length + 3 bytes + 1 zero pad = 8 bytes
  const buf = w.toBuffer();
  assert.equal(buf.length, 8);
  assert.equal(buf.readUInt32BE(0), 3);
  assert.equal(buf[7], 0);
});

test('09. ClaimPredicate encodes compound AND / NOT / BEFORE_ABSOLUTE_TIME predicates cleanly', () => {
  const w = new XdrWriter();
  encodeClaimPredicate(w, {
    type: 'and',
    predicates: [
      { type: 'not', predicate: { type: 'beforeAbsoluteTime', timestamp: 1798000000 } },
      { type: 'beforeAbsoluteTime', timestamp: 1798003600 }
    ]
  });
  const buf = w.toBuffer();
  assert.equal(buf.length % 4, 0);
  assert.equal(buf.readUInt32BE(0), 1); // CLAIM_PREDICATE_AND
  assert.equal(buf.readUInt32BE(4), 2); // 2 sub-predicates
});

test('10. computeClaimableBalanceId matches live Stellar Core Testnet ledger #6448529 vector bit-for-bit', () => {
  // Verified against live Stellar Testnet TX 4c365f6d5c24c3a1ea3f3ef4e5f82ef30539b38fad3b0854afbefac9cb37606b
  const liveMatch = computeClaimableBalanceId({
    sourceAccount: 'GCLE3DY7V26DH4C2B46CZ6XDKQ4HRLPW4IHODNKGSZJAGM5X4QVOR4RP',
    seqNum: '27696216867340289',
    opIndex: 0
  });
  assert.equal(liveMatch, '00000000eef0ba750a376ea654b4cf043f2dcdc2f5ed7789acba7007c49cabb6470afb73');

  const idC = computeClaimableBalanceId({
    sourceAccount: 'GCLE3DY7V26DH4C2B46CZ6XDKQ4HRLPW4IHODNKGSZJAGM5X4QVOR4RP',
    seqNum: '27696216867340290',
    opIndex: 0
  });
  assert.notEqual(liveMatch, idC);
});

test('11. buildMilestoneEscrowTx produces signed XDR envelope with CreateClaimableBalance + ManageData', () => {
  const client = StellarKeypair.random();
  const agent = StellarKeypair.random();
  const specHash = hashDeliverableProof({ task: 'audit', version: 1 });
  const tx = buildMilestoneEscrowTx({
    clientPublicKey: client.publicKey(),
    agentPublicKey: agent.publicKey(),
    seqNum: '42',
    amountXlm: '12.5',
    escrowId: 'orb_test_01',
    specHashHex: specHash,
    expiryUnix: Math.floor(Date.now() / 1000) + 3600,
    signerKeypair: client
  });
  assert.equal(tx.signed, true);
  assert.equal(tx.signatureCount, 1);
  assert.equal(tx.feeStroops, 2000);
  assert.match(tx.txHash, /^[0-9a-f]{64}$/);
  assert.match(tx.expectedBalanceId, /^00000000[0-9a-f]{64}$/);
  assert.ok(Buffer.from(tx.envelopeXdr, 'base64').length > 200);
});

test('12. buildMilestoneEscrowTx without signer produces unsigned Freighter-ready XDR', () => {
  const client = StellarKeypair.random();
  const agent = StellarKeypair.random();
  const tx = buildMilestoneEscrowTx({
    clientPublicKey: client.publicKey(),
    agentPublicKey: agent.publicKey(),
    seqNum: '99',
    amountXlm: '5',
    escrowId: 'orb_unsigned',
    specHashHex: hashDeliverableProof('spec'),
    expiryUnix: Math.floor(Date.now() / 1000) + 1800,
    signerKeypair: null
  });
  assert.equal(tx.signed, false);
  assert.equal(tx.signatureCount, 0);
});

test('13. buildClaimEscrowTx validates ClaimableBalanceID format and signs properly', () => {
  const agent = StellarKeypair.random();
  const validBalId = `00000000${'ab'.repeat(32)}`;
  const tx = buildClaimEscrowTx({
    claimerPublicKey: agent.publicKey(),
    seqNum: '7',
    balanceId: validBalId,
    deliverableProofHashHex: hashDeliverableProof('result'),
    escrowId: 'orb_claim_1',
    signerKeypair: agent
  });
  assert.equal(tx.signed, true);
  assert.equal(tx.feeStroops, 2000);
  assert.throws(() => buildClaimEscrowTx({
    claimerPublicKey: agent.publicKey(),
    seqNum: '7',
    balanceId: 'invalid-balance-id',
    signerKeypair: agent
  }));
});

test('14. buildStreamingMicropaymentTx encodes Payment + MEMO_HASH cleanly', () => {
  const sender = StellarKeypair.random();
  const recipient = StellarKeypair.random();
  const tx = buildStreamingMicropaymentTx({
    senderPublicKey: sender.publicKey(),
    recipientPublicKey: recipient.publicKey(),
    seqNum: '12',
    amountXlm: '0.0155',
    usageProofHashHex: hashDeliverableProof({ tokens: 3000 }),
    signerKeypair: sender
  });
  assert.equal(tx.signed, true);
  assert.equal(tx.feeStroops, 1000);
  assert.match(tx.txHash, /^[0-9a-f]{64}$/);
});

test('15. encodeTransactionV1 rejects empty operations list', () => {
  const kp = StellarKeypair.random();
  assert.throws(() => encodeTransactionV1({
    sourceAccount: kp.publicKey(),
    fee: 100,
    seqNum: 1n,
    operations: []
  }));
});

// --- 3. OrbitPay Engine Lifecycle Tests (Deterministic Offline Sandbox) ---

test('16. OrbitPayEngine full escrow lifecycle: generate -> fund -> escrow -> proof -> claim -> balances updated', async () => {
  const engine = new OrbitPayEngine({ offlineMode: true });
  const client = engine.generateWallet({ role: 'client', label: 'C1' });
  const agent = engine.generateWallet({ role: 'agent', label: 'A1' });

  await engine.fundWallet(client.publicKey);
  await engine.fundWallet(agent.publicKey);

  const escrow = await engine.createMilestoneEscrow({
    clientPublicKey: client.publicKey,
    agentPublicKey: agent.publicKey,
    taskTitle: 'Build Parser',
    milestoneSpec: 'Zero dependencies',
    amountXlm: '40.0',
    ttlSeconds: 3600
  });
  assert.equal(escrow.status, 'FUNDED_ON_CHAIN');
  assert.equal(escrow.balanceIdMatchesDeterministic, true);

  // Claiming before deliverable proof must fail
  await assert.rejects(() => engine.claimMilestoneEscrow({ escrowId: escrow.escrowId }), /proof must be submitted/i);

  const verified = engine.submitDeliverableProof({
    escrowId: escrow.escrowId,
    deliverableOutput: '{"ok":true,"passed":24}'
  });
  assert.equal(verified.status, 'PROOF_VERIFIED');
  assert.match(verified.deliverableProofHashHex, /^[0-9a-f]{64}$/);

  const released = await engine.claimMilestoneEscrow({ escrowId: escrow.escrowId });
  assert.equal(released.status, 'RELEASED_ON_CHAIN');
  assert.match(released.claimTxHash, /^[0-9a-f]{64}$/);

  const agentAcct = await engine.getWalletAccount(agent.publicKey);
  // Started at 10000, gained 40, paid 0.0002 fee => 10039.9998
  assert.equal(agentAcct.balanceXlm, '10039.9998');
});

test('17. OrbitPayEngine dispute pause blocks agent from claiming escrow', async () => {
  const engine = new OrbitPayEngine({ offlineMode: true });
  const client = engine.generateWallet({ role: 'client' });
  const agent = engine.generateWallet({ role: 'agent' });
  await engine.fundWallet(client.publicKey);
  await engine.fundWallet(agent.publicKey);

  const escrow = await engine.createMilestoneEscrow({
    clientPublicKey: client.publicKey,
    agentPublicKey: agent.publicKey,
    taskTitle: 'Disputed Task',
    milestoneSpec: 'Strict schema',
    amountXlm: '10.0'
  });
  engine.submitDeliverableProof({ escrowId: escrow.escrowId, deliverableOutput: 'partial' });
  const paused = engine.pauseEscrowDispute({ escrowId: escrow.escrowId, reason: 'Schema mismatch' });
  assert.equal(paused.status, 'DISPUTED');

  await assert.rejects(() => engine.claimMilestoneEscrow({ escrowId: escrow.escrowId }), /DISPUTED/);
});

test('18. OrbitPayEngine rejects identical client and agent public keys', async () => {
  const engine = new OrbitPayEngine({ offlineMode: true });
  const client = engine.generateWallet({ role: 'client' });
  await engine.fundWallet(client.publicKey);
  await assert.rejects(() => engine.createMilestoneEscrow({
    clientPublicKey: client.publicKey,
    agentPublicKey: client.publicKey,
    taskTitle: 'Self',
    milestoneSpec: 'Invalid',
    amountXlm: '5'
  }), /distinct/);
});

test('19. OrbitPayEngine quoteStreamingUsage & executeStreamingMicropayment settle exact metered stroops', async () => {
  const engine = new OrbitPayEngine({ offlineMode: true });
  const client = engine.generateWallet({ role: 'client' });
  const agent = engine.generateWallet({ role: 'agent' });
  await engine.fundWallet(client.publicKey);
  await engine.fundWallet(agent.publicKey);

  const quote = engine.quoteStreamingUsage({ promptTokens: 2500, completionTokens: 1500, toolCalls: 2 });
  // 10_000 base + 4*5_000 tokens + 2*25_000 tools = 80_000 stroops = 0.008 XLM
  assert.equal(quote.amountStroops, '80000');
  assert.equal(quote.amountXlm, '0.008');

  const payment = await engine.executeStreamingMicropayment({
    senderPublicKey: client.publicKey,
    recipientPublicKey: agent.publicKey,
    promptTokens: 2500,
    completionTokens: 1500,
    toolCalls: 2
  });
  assert.equal(payment.amountXlm, '0.008');
  assert.match(payment.txHash, /^[0-9a-f]{64}$/);

  const summary = engine.getSummary();
  assert.equal(summary.streamPaymentCount, 1);
  assert.equal(summary.totalStreamedXlm, '0.008');
});

test('20. OrbitPayEngine prepareUnsignedEscrowXdr supports Freighter non-custodial flow', async () => {
  const engine = new OrbitPayEngine({ offlineMode: true });
  const externalClient = StellarKeypair.random();
  const agent = engine.generateWallet({ role: 'agent' });
  await engine.fundWallet(externalClient.publicKey());

  const prepared = await engine.prepareUnsignedEscrowXdr({
    clientPublicKey: externalClient.publicKey(),
    agentPublicKey: agent.publicKey,
    taskTitle: 'Freighter Task',
    milestoneSpec: 'Signed in browser',
    amountXlm: '15.0'
  });
  assert.match(prepared.expectedBalanceId, /^00000000[0-9a-f]{64}$/);
  assert.ok(prepared.unsignedEnvelopeXdr.length > 100);
});

// --- 4. HTTP REST API & Static Dashboard Integration Tests ---

test('21. HTTP Server serves Dashboard UI, health, network status, and Soroban contract source', async () => {
  const { server } = createAppServer({ offlineMode: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /OrbitPay AI/);

    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.mode, 'offline-sandbox');

    const net = await (await fetch(`${base}/api/network/status`)).json();
    assert.equal(net.horizon.ok, true);
    assert.equal(net.sorobanRpc.ok, true);

    const contract = await (await fetch(`${base}/api/contract/source`)).json();
    assert.match(contract.source, /pub fn create_escrow/);
    assert.match(contract.source, /pub fn release_milestone/);
    assert.match(contract.source, /pub fn refund_expired/);
    assert.match(contract.source, /pub fn dispute_pause/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('22. HTTP API full E2E flow: wallets -> fund -> escrow -> deliver -> claim -> stream -> verify TX', async () => {
  const { server } = createAppServer({ offlineMode: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  const post = async (urlPath, body) => {
    const r = await fetch(`${base}${urlPath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const json = await r.json();
    assert.ok(r.ok, `POST ${urlPath} failed (${r.status}): ${JSON.stringify(json)}`);
    return json;
  };

  try {
    const client = await post('/api/wallets/generate', { role: 'client', label: 'API-Client' });
    const agent = await post('/api/wallets/generate', { role: 'agent', label: 'API-Agent' });
    await post('/api/wallets/fund', { publicKey: client.publicKey });
    await post('/api/wallets/fund', { publicKey: agent.publicKey });

    const escrow = await post('/api/escrows/create', {
      clientPublicKey: client.publicKey,
      agentPublicKey: agent.publicKey,
      taskTitle: 'API Integration Escrow',
      milestoneSpec: 'Return signed receipt',
      amountXlm: '12.5'
    });
    assert.equal(escrow.status, 'FUNDED_ON_CHAIN');

    await post(`/api/escrows/${escrow.escrowId}/deliver`, {
      deliverableOutput: '{"result":"complete"}'
    });
    const claimed = await post(`/api/escrows/${escrow.escrowId}/claim`, {});
    assert.equal(claimed.status, 'RELEASED_ON_CHAIN');

    const stream = await post('/api/streams/pay', {
      senderPublicKey: client.publicKey,
      recipientPublicKey: agent.publicKey,
      promptTokens: 1000,
      completionTokens: 1000,
      toolCalls: 1
    });
    assert.equal(stream.amountXlm, '0.0045');

    const verified = await (await fetch(`${base}/api/tx/verify/${claimed.claimTxHash}`)).json();
    assert.equal(verified.found, true);
    assert.equal(verified.successful, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('23. Soroban smart contract file contains all required escrow entrypoints and Rust unit tests', async () => {
  const rsPath = path.join(ROOT_DIR, 'contracts', 'orbit_escrow', 'src', 'lib.rs');
  const rs = await fs.readFile(rsPath, 'utf8');
  for (const fnName of [
    'pub fn create_escrow',
    'pub fn submit_proof',
    'pub fn release_milestone',
    'pub fn dispute_pause',
    'pub fn resolve_dispute',
    'pub fn refund_expired',
    'pub fn get_escrow',
    '#[cfg(test)]'
  ]) {
    assert.ok(rs.includes(fnName), `Missing expected Soroban symbol: ${fnName}`);
  }
});

test('24. Optional live Stellar Horizon Testnet health check (when online)', async () => {
  if (process.env.ORBITPAY_SKIP_NETWORK === 'true') {
    return;
  }
  const horizon = new StellarHorizonClient({ offlineMode: false, timeoutMs: 12000 });
  const status = await horizon.getNetworkStatus();
  assert.equal(status.horizon.ok, true, `Horizon Testnet check failed: ${status.horizon.error}`);
  assert.equal(status.horizon.networkPassphrase, TESTNET_NETWORK_PASSPHRASE);
  assert.equal(status.sorobanRpc.ok, true, `Soroban RPC check failed: ${status.sorobanRpc.error}`);
});

// --- 5. Security Hardening, Validation Guards & Proof Integrity Tests ---

test('25. HTTP Server serves favicon.svg, enforces security headers, and blocks path traversal', async () => {
  const { server } = createAppServer({ offlineMode: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    assert.ok(htmlRes.headers.get('content-security-policy'), 'HTML must send CSP header');
    assert.equal(htmlRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(htmlRes.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');

    const favRes = await fetch(`${base}/favicon.svg`);
    assert.equal(favRes.status, 200);
    assert.match(favRes.headers.get('content-type') || '', /image\/svg\+xml/);

    const travRes = await fetch(`${base}/..%2Fpackage.json`);
    assert.ok(travRes.status === 403 || travRes.status === 404, `Expected 403/404 for traversal, got ${travRes.status}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('26. OrbitPayEngine blocks self-escrow XDR preparation and self-streaming micropayments', async () => {
  const engine = new OrbitPayEngine({ offlineMode: true });
  const wallet = engine.generateWallet({ role: 'client' });
  await engine.fundWallet(wallet.publicKey);

  await assert.rejects(() => engine.prepareUnsignedEscrowXdr({
    clientPublicKey: wallet.publicKey,
    agentPublicKey: wallet.publicKey,
    taskTitle: 'Self XDR',
    milestoneSpec: 'Invalid',
    amountXlm: '5.0'
  }), /distinct/);

  await assert.rejects(() => engine.executeStreamingMicropayment({
    senderPublicKey: wallet.publicKey,
    recipientPublicKey: wallet.publicKey,
    promptTokens: 100,
    completionTokens: 100,
    toolCalls: 1
  }), /distinct/);
});

test('27. LIVE_TESTNET_PROOF.json contains all 3 verified TXs and zero Stellar secret seeds', async () => {
  const raw = await fs.readFile(path.join(ROOT_DIR, 'docs', 'LIVE_TESTNET_PROOF.json'), 'utf8');
  assert.doesNotMatch(raw, /"S[A-Z2-7]{55}"/, 'Secret seed must NEVER be stored in proof artifact');
  const proof = JSON.parse(raw);
  assert.equal(proof.escrowVerification.deterministicBalanceIdMatch, true);
  assert.equal(proof.transactions.createEscrow.successful, true);
  assert.equal(proof.transactions.claimEscrow.successful, true);
  assert.equal(proof.transactions.streamingMicropayment.successful, true);
  assert.match(proof.transactions.createEscrow.hash, /^[0-9a-f]{64}$/);
  assert.match(proof.transactions.claimEscrow.hash, /^[0-9a-f]{64}$/);
  assert.match(proof.transactions.streamingMicropayment.hash, /^[0-9a-f]{64}$/);
});

test('28. Public source and docs contain zero local paths, LAN IPs, or embedded API tokens', async () => {
  const forbidden = [
    /[A-Za-z]:\\Users\\/i,
    /\/Users\/[A-Za-z0-9_.-]+\//,
    /\/home\/[A-Za-z0-9_.-]+\//,
    /192\.168\.\d+\.\d+/,
    /sk-[A-Za-z0-9]{20,}/,
    /ghp_[A-Za-z0-9]{20,}/,
    /AIza[A-Za-z0-9_-]{30,}/
  ];
  const filesToScan = [
    'README.md',
    'package.json',
    'public/index.html',
    'public/app.js',
    'public/styles.css',
    'public/favicon.svg',
    'src/server.mjs',
    'src/engine/orbitEngine.mjs',
    'src/stellar/strkey.mjs',
    'src/stellar/xdr.mjs',
    'src/stellar/txBuilder.mjs',
    'src/stellar/horizonClient.mjs',
    'contracts/orbit_escrow/Cargo.toml',
    'contracts/orbit_escrow/src/lib.rs',
    'scripts/live_testnet_verify.mjs',
    'docs/LIVE_TESTNET_PROOF.json'
  ];
  for (const rel of filesToScan) {
    const content = await fs.readFile(path.join(ROOT_DIR, rel), 'utf8');
    for (const pat of forbidden) {
      assert.doesNotMatch(content, pat, `Leak detected in ${rel}: ${pat}`);
    }
  }
});
