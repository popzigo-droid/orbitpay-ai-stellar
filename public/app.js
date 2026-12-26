/**
 * OrbitPay AI — Interactive Frontend Controller (Zero CDN / Zero Dependencies)
 * Connects to OrbitPay REST API + optional Freighter Browser Wallet (`window.freighterApi`).
 */

const state = {
  wallets: [],
  balances: {},
  summary: null,
  freighterPubKey: null
};

const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function logEvent(msg, level = 'info') {
  const container = $('activityLog');
  const line = document.createElement('div');
  line.className = `log-line ${level === 'ok' ? 'ok' : level === 'err' ? 'err' : ''}`;
  const ts = new Date().toLocaleTimeString('en-GB', { hour12: false });
  line.textContent = `[${ts}] ${msg}`;
  container.prepend(line);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

function shortKey(key) {
  if (!key || key.length < 14) return key || '—';
  return `${key.slice(0, 6)}...${key.slice(-6)}`;
}

async function checkNetworkStatus() {
  try {
    const net = await api('/api/network/status');
    const hBadge = $('badgeHorizon');
    const sBadge = $('badgeSoroban');
    $('kpiMode').textContent = net.mode === 'live-testnet' ? 'LIVE TESTNET' : 'OFFLINE SANDBOX';

    if (net.horizon?.ok) {
      hBadge.textContent = `Horizon v${String(net.horizon.horizonVersion).split('-')[0]} OK`;
      hBadge.className = 'pill pill-ok';
      $('kpiLedger').textContent = `Ledger #${net.horizon.coreLatestLedger}`;
    } else {
      hBadge.textContent = 'Horizon offline';
      hBadge.className = 'pill pill-warn';
    }

    if (net.sorobanRpc?.ok) {
      sBadge.textContent = `Soroban RPC #${net.sorobanRpc.latestLedger}`;
      sBadge.className = 'pill pill-ok';
    } else {
      sBadge.textContent = 'Soroban RPC unavailable';
      sBadge.className = 'pill pill-warn';
    }
  } catch (err) {
    logEvent(`Network status check failed: ${err.message}`, 'err');
  }
}

function detectFreighter() {
  const badge = $('badgeFreighter');
  if (typeof window.freighterApi !== 'undefined') {
    badge.textContent = 'Freighter Detected';
    badge.className = 'pill pill-ok';
  } else {
    badge.textContent = 'Freighter: Not Installed (Local Keypair Ready)';
    badge.className = 'pill pill-muted';
  }
}

async function connectFreighter() {
  try {
    if (typeof window.freighterApi === 'undefined') {
      logEvent('Freighter browser extension not detected. Install Freighter or use built-in Testnet keypairs.', 'err');
      return;
    }
    if (typeof window.freighterApi.requestAccess === 'function') {
      const access = await window.freighterApi.requestAccess();
      state.freighterPubKey = access?.address || access;
    } else if (typeof window.freighterApi.getPublicKey === 'function') {
      state.freighterPubKey = await window.freighterApi.getPublicKey();
    }
    if (state.freighterPubKey) {
      $('badgeFreighter').textContent = `Freighter: ${shortKey(state.freighterPubKey)}`;
      $('badgeFreighter').className = 'pill pill-ok';
      logEvent(`Connected Freighter wallet ${state.freighterPubKey}`, 'ok');
    }
  } catch (err) {
    logEvent(`Freighter connection error: ${err.message}`, 'err');
  }
}

async function refreshState() {
  const data = await api('/api/state');
  state.wallets = data.wallets || [];
  state.summary = data.summary || null;
  renderSummary();
  renderWallets();
  renderWalletSelects();
  renderEscrows();
  renderStreams();
}

function renderSummary() {
  if (!state.summary) return;
  $('kpiEscrowed').textContent = `${state.summary.totalEscrowedXlm} XLM`;
  $('kpiEscrowCount').textContent = `${state.summary.escrowCount} escrows`;
  $('kpiReleased').textContent = `${state.summary.totalReleasedXlm} XLM`;
  $('kpiReleasedCount').textContent = `${state.summary.releasedEscrowCount} settled on-chain`;
  $('kpiStreamed').textContent = `${state.summary.totalStreamedXlm} XLM`;
  $('kpiStreamCount').textContent = `${state.summary.streamPaymentCount} micropayments`;
}

function renderWallets() {
  const container = $('walletList');
  if (state.wallets.length === 0) {
    container.className = 'stack-list empty-hint';
    container.innerHTML = 'No active Testnet wallets yet. Click <strong>1-Click Provision Client + Agent</strong> to fund real Stellar Testnet accounts.';
    return;
  }
  container.className = 'stack-list';
  container.innerHTML = state.wallets.map((w) => {
    const bal = state.balances[w.publicKey];
    const balText = bal ? `${Number(bal.balanceXlm).toFixed(4)} XLM` : 'Unfunded / Check';
    return `
      <div class="item-card">
        <div class="item-row">
          <div>
            <strong>${escapeHtml(w.label)}</strong>
            <span class="tag">${escapeHtml(w.role.toUpperCase())}</span>
          </div>
          <strong>${escapeHtml(balText)}</strong>
        </div>
        <div class="mono">${escapeHtml(w.publicKey)}</div>
        <div class="item-row">
          <a href="https://stellar.expert/explorer/testnet/account/${encodeURIComponent(w.publicKey)}" target="_blank" rel="noopener">View on Stellar Expert &nearr;</a>
          <button class="btn btn-secondary" type="button" data-fund="${escapeHtml(w.publicKey)}">Fund via Friendbot</button>
        </div>
      </div>
    `;
  }).join('');

  container.querySelectorAll('[data-fund]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const pk = btn.getAttribute('data-fund');
      btn.disabled = true;
      btn.textContent = 'Funding...';
      try {
        const res = await api('/api/wallets/fund', { method: 'POST', body: JSON.stringify({ publicKey: pk }) });
        state.balances[pk] = { balanceXlm: res.balanceXlm };
        logEvent(`Funded ${shortKey(pk)} via Friendbot -> ${res.balanceXlm} XLM`, 'ok');
        renderWallets();
      } catch (err) {
        logEvent(`Friendbot funding failed: ${err.message}`, 'err');
      } finally {
        btn.disabled = false;
      }
    });
  });
}

function renderWalletSelects() {
  const clients = state.wallets.filter((w) => w.role === 'client');
  const agents = state.wallets.filter((w) => w.role === 'agent');
  const all = state.wallets;

  const fill = (selectId, primaryList) => {
    const sel = $(selectId);
    const prev = sel.value;
    const list = primaryList.length > 0 ? primaryList : all;
    sel.innerHTML = list.map((w) =>
      `<option value="${escapeHtml(w.publicKey)}">${escapeHtml(w.label)} (${shortKey(w.publicKey)})</option>`
    ).join('');
    if (prev && list.some((w) => w.publicKey === prev)) {
      sel.value = prev;
    }
  };

  fill('escrowClient', clients);
  fill('escrowAgent', agents);
  fill('streamSender', clients);
  fill('streamRecipient', agents);
}

function renderEscrows() {
  const container = $('escrowList');
  const escrows = state.summary?.escrows || [];
  if (escrows.length === 0) {
    container.className = 'escrow-cards empty-hint';
    container.textContent = 'No active escrows yet. Create a Milestone Escrow above to broadcast a live Stellar Claimable Balance transaction.';
    return;
  }
  container.className = 'escrow-cards';
  container.innerHTML = escrows.map((e) => {
    const statusClass = e.status === 'RELEASED_ON_CHAIN' ? 'pill-ok' : e.status === 'DISPUTED' ? 'pill-warn' : 'pill-muted';
    const canDeliver = e.status === 'FUNDED_ON_CHAIN';
    const canClaim = e.status === 'PROOF_VERIFIED';
    const canDispute = e.status === 'FUNDED_ON_CHAIN' || e.status === 'PROOF_VERIFIED';

    return `
      <div class="item-card">
        <div class="item-row">
          <strong>${escapeHtml(e.taskTitle)}</strong>
          <span class="pill ${statusClass}">${escapeHtml(e.status)}</span>
        </div>
        <div class="item-row">
          <span>Escrow ID: <code class="mono">${escapeHtml(e.escrowId)}</code></span>
          <strong>${escapeHtml(e.amountXlm)} XLM</strong>
        </div>
        <div class="mono">ClaimableBalanceID: ${escapeHtml(e.claimableBalanceId)}</div>
        <div class="mono">Spec SHA-256: ${escapeHtml(e.specHashHex.slice(0, 32))}...</div>
        <div class="item-row">
          <a href="${escapeHtml(e.createExplorerUrl)}" target="_blank" rel="noopener">Create TX (#${escapeHtml(e.createLedger)}) &nearr;</a>
          ${e.claimExplorerUrl ? `<a href="${escapeHtml(e.claimExplorerUrl)}" target="_blank" rel="noopener">Claim TX (#${escapeHtml(e.claimLedger)}) &nearr;</a>` : ''}
        </div>
        ${e.deliverableProofHashHex ? `<div class="mono">Deliverable Proof SHA-256: ${escapeHtml(e.deliverableProofHashHex)}</div>` : ''}
        <div class="form-actions">
          ${canDeliver ? `<button class="btn btn-secondary" type="button" data-deliver="${escapeHtml(e.escrowId)}">1. Submit AI Deliverable Proof</button>` : ''}
          ${canClaim ? `<button class="btn btn-success" type="button" data-claim="${escapeHtml(e.escrowId)}">2. Agent Claim On-Chain Payout</button>` : ''}
          ${canDispute ? `<button class="btn btn-danger" type="button" data-dispute="${escapeHtml(e.escrowId)}">Dispute Pause</button>` : ''}
        </div>
      </div>
    `;
  }).join('');

  container.querySelectorAll('[data-deliver]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const escrowId = btn.getAttribute('data-deliver');
      const sampleDeliverable = JSON.stringify({
        status: 'verified',
        checksPassed: 18,
        criticalIssues: 0,
        completedAt: new Date().toISOString()
      });
      try {
        const updated = await api(`/api/escrows/${escrowId}/deliver`, {
          method: 'POST',
          body: JSON.stringify({ deliverableOutput: sampleDeliverable, agentSignatureNote: 'Autonomous AI Agent v1.0' })
        });
        logEvent(`Deliverable SHA-256 proof verified for ${escrowId}: ${updated.deliverableProofHashHex.slice(0, 16)}...`, 'ok');
        await refreshState();
      } catch (err) {
        logEvent(`Deliverable proof failed: ${err.message}`, 'err');
      }
    });
  });

  container.querySelectorAll('[data-claim]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const escrowId = btn.getAttribute('data-claim');
      btn.disabled = true;
      btn.textContent = 'Claiming on Stellar...';
      try {
        const updated = await api(`/api/escrows/${escrowId}/claim`, { method: 'POST', body: '{}' });
        logEvent(`Escrow ${escrowId} CLAIMED on Stellar Testnet! TX: ${updated.claimTxHash}`, 'ok');
        await refreshBalances();
        await refreshState();
      } catch (err) {
        logEvent(`On-chain claim failed: ${err.message}`, 'err');
      } finally {
        btn.disabled = false;
      }
    });
  });

  container.querySelectorAll('[data-dispute]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const escrowId = btn.getAttribute('data-dispute');
      try {
        await api(`/api/escrows/${escrowId}/dispute`, {
          method: 'POST',
          body: JSON.stringify({ reason: 'Paused by operator for arbitration review' })
        });
        logEvent(`Escrow ${escrowId} paused in DISPUTED status.`, 'err');
        await refreshState();
      } catch (err) {
        logEvent(`Dispute pause failed: ${err.message}`, 'err');
      }
    });
  });
}

function renderStreams() {
  const container = $('streamHistory');
  const list = state.summary?.streamPayments || [];
  if (list.length === 0) {
    container.className = 'stack-list empty-hint';
    container.textContent = 'No streaming micropayments settled in this session yet.';
    return;
  }
  container.className = 'stack-list';
  container.innerHTML = list.slice(0, 8).map((p) => `
    <div class="item-card">
      <div class="item-row">
        <strong>${escapeHtml(p.amountXlm)} XLM</strong>
        <span class="tag">${p.promptTokens + p.completionTokens} tok / ${p.toolCalls} tools</span>
      </div>
      <div class="mono">Receipt MEMO_HASH: ${escapeHtml(p.usageProofHashHex.slice(0, 32))}...</div>
      <div class="item-row">
        <span class="mono">TX ${shortKey(p.txHash)}</span>
        <a href="${escapeHtml(p.explorerUrl)}" target="_blank" rel="noopener">Stellar Expert (#${escapeHtml(p.ledger)}) &nearr;</a>
      </div>
    </div>
  `).join('');
}

async function refreshBalances() {
  for (const w of state.wallets) {
    try {
      const acct = await api(`/api/wallets/${w.publicKey}`);
      state.balances[w.publicKey] = acct;
    } catch {
      // Unfunded account returns 404 on Horizon until Friendbot creates it
    }
  }
  renderWallets();
}

async function updateStreamQuote() {
  try {
    const q = await api('/api/streams/quote', {
      method: 'POST',
      body: JSON.stringify({
        promptTokens: Number($('streamPromptTokens').value || 0),
        completionTokens: Number($('streamCompletionTokens').value || 0),
        toolCalls: Number($('streamToolCalls').value || 0)
      })
    });
    $('streamQuoteValue').textContent = `${q.amountXlm} XLM`;
    $('streamQuoteStroops').textContent = `${Number(q.amountStroops).toLocaleString('en-US')} stroops`;
  } catch {
    // ignore transient input state
  }
}

async function loadLiveProofBundle() {
  const box = $('liveProofBox');
  try {
    const proof = await api('/api/proof/live');
    box.className = 'stack-list';
    const items = [
      { label: '1. Milestone Escrow Created', tx: proof.transactions?.createEscrow },
      { label: '2. Agent Milestone Claimed', tx: proof.transactions?.claimEscrow },
      { label: '3. Streaming AI Micropayment', tx: proof.transactions?.streamingMicropayment }
    ].filter((x) => x.tx && x.tx.hash);

    box.innerHTML = items.map((item) => `
      <div class="item-card">
        <div class="item-row">
          <strong>${escapeHtml(item.label)}</strong>
          <span class="pill pill-ok">Ledger #${escapeHtml(item.tx.ledger)}</span>
        </div>
        <div class="mono">${escapeHtml(item.tx.hash)}</div>
        <div class="item-row">
          <button class="btn btn-ghost" type="button" data-verify-hash="${escapeHtml(item.tx.hash)}">Inspect Live via Horizon</button>
          <a href="${escapeHtml(item.tx.explorerUrl)}" target="_blank" rel="noopener">Stellar Expert &nearr;</a>
        </div>
      </div>
    `).join('');

    box.querySelectorAll('[data-verify-hash]').forEach((btn) => {
      btn.addEventListener('click', () => {
        $('verifyTxHash').value = btn.getAttribute('data-verify-hash');
        $('verifyTxForm').requestSubmit();
      });
    });
  } catch {
    box.textContent = 'Run "npm run verify-testnet" to generate and persist verifiable Testnet TX proofs.';
  }
}

async function bootstrap() {
  detectFreighter();
  await checkNetworkStatus();
  await refreshState();
  await updateStreamQuote();
  await loadLiveProofBundle();

  $('btnConnectFreighter').addEventListener('click', connectFreighter);

  $('btnQuickDemo').addEventListener('click', async () => {
    const btn = $('btnQuickDemo');
    btn.disabled = true;
    btn.textContent = 'Provisioning on Testnet...';
    try {
      const client = await api('/api/wallets/generate', { method: 'POST', body: JSON.stringify({ role: 'client', label: 'Client-Treasury' }) });
      const agent = await api('/api/wallets/generate', { method: 'POST', body: JSON.stringify({ role: 'agent', label: 'AI-Agent-Worker' }) });
      logEvent(`Generated Client (${shortKey(client.publicKey)}) & AI Agent (${shortKey(agent.publicKey)})`, 'ok');

      const [cFund, aFund] = await Promise.all([
        api('/api/wallets/fund', { method: 'POST', body: JSON.stringify({ publicKey: client.publicKey }) }),
        api('/api/wallets/fund', { method: 'POST', body: JSON.stringify({ publicKey: agent.publicKey }) })
      ]);
      state.balances[client.publicKey] = { balanceXlm: cFund.balanceXlm };
      state.balances[agent.publicKey] = { balanceXlm: aFund.balanceXlm };
      logEvent(`Friendbot funded both accounts (10,000 XLM each) on Stellar Testnet!`, 'ok');
      await refreshState();
    } catch (err) {
      logEvent(`Quick provision failed: ${err.message}`, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = '1-Click Provision Client + Agent';
    }
  });

  $('btnGenClient').addEventListener('click', async () => {
    const w = await api('/api/wallets/generate', { method: 'POST', body: JSON.stringify({ role: 'client' }) });
    logEvent(`Generated Client keypair: ${w.publicKey}`, 'ok');
    await refreshState();
  });

  $('btnGenAgent').addEventListener('click', async () => {
    const w = await api('/api/wallets/generate', { method: 'POST', body: JSON.stringify({ role: 'agent' }) });
    logEvent(`Generated AI Agent keypair: ${w.publicKey}`, 'ok');
    await refreshState();
  });

  $('btnRefreshBalances').addEventListener('click', async () => {
    await refreshBalances();
    logEvent('Refreshed live balances from Horizon Testnet.', 'ok');
  });

  $('escrowForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const btn = $('btnCreateEscrow');
    btn.disabled = true;
    btn.textContent = 'Submitting to Stellar...';
    try {
      const escrow = await api('/api/escrows/create', {
        method: 'POST',
        body: JSON.stringify({
          clientPublicKey: $('escrowClient').value,
          agentPublicKey: $('escrowAgent').value,
          taskTitle: $('escrowTitle').value,
          milestoneSpec: $('escrowSpec').value,
          amountXlm: $('escrowAmount').value,
          ttlSeconds: Number($('escrowTtl').value || 3600)
        })
      });
      logEvent(`Locked ${escrow.amountXlm} XLM on Stellar Testnet! TX: ${escrow.createTxHash}`, 'ok');
      await refreshBalances();
      await refreshState();
    } catch (err) {
      logEvent(`Create escrow failed: ${err.message}`, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Lock Escrow On-Chain (Testnet)';
    }
  });

  $('btnFreighterEscrow').addEventListener('click', async () => {
    const box = $('freighterXdrBox');
    try {
      const clientKey = state.freighterPubKey || $('escrowClient').value;
      const prepared = await api('/api/escrows/prepare-xdr', {
        method: 'POST',
        body: JSON.stringify({
          clientPublicKey: clientKey,
          agentPublicKey: $('escrowAgent').value,
          taskTitle: $('escrowTitle').value,
          milestoneSpec: $('escrowSpec').value,
          amountXlm: $('escrowAmount').value,
          ttlSeconds: Number($('escrowTtl').value || 3600)
        })
      });
      box.classList.remove('hidden');
      box.textContent = `Unsigned XDR ready for Freighter:\nExpected BalanceID: ${prepared.expectedBalanceId}\nTX Hash: ${prepared.txHash}\n\nXDR:\n${prepared.unsignedEnvelopeXdr}`;
      logEvent('Prepared unsigned ClaimableBalance XDR envelope for Freighter signing.', 'ok');

      if (state.freighterPubKey && typeof window.freighterApi?.signTransaction === 'function') {
        const signed = await window.freighterApi.signTransaction(prepared.unsignedEnvelopeXdr, {
          networkPassphrase: prepared.networkPassphrase
        });
        const signedXdr = typeof signed === 'string' ? signed : signed?.signedTxXdr;
        if (signedXdr) {
          const submitted = await api('/api/tx/submit-xdr', { method: 'POST', body: JSON.stringify({ signedEnvelopeXdr: signedXdr }) });
          logEvent(`Freighter-signed transaction confirmed on Horizon! TX: ${submitted.hash}`, 'ok');
        }
      }
    } catch (err) {
      logEvent(`Freighter XDR flow error: ${err.message}`, 'err');
    }
  });

  ['streamPromptTokens', 'streamCompletionTokens', 'streamToolCalls'].forEach((id) => {
    $(id).addEventListener('input', updateStreamQuote);
  });

  $('streamForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const btn = $('btnSendStream');
    btn.disabled = true;
    btn.textContent = 'Settling on Stellar...';
    try {
      const payment = await api('/api/streams/pay', {
        method: 'POST',
        body: JSON.stringify({
          senderPublicKey: $('streamSender').value,
          recipientPublicKey: $('streamRecipient').value,
          promptTokens: Number($('streamPromptTokens').value || 0),
          completionTokens: Number($('streamCompletionTokens').value || 0),
          toolCalls: Number($('streamToolCalls').value || 0)
        })
      });
      logEvent(`Streaming micropayment (${payment.amountXlm} XLM) confirmed! TX: ${payment.txHash}`, 'ok');
      await refreshBalances();
      await refreshState();
    } catch (err) {
      logEvent(`Streaming micropayment failed: ${err.message}`, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Settle Streaming Micropayment';
    }
  });

  $('verifyTxForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const hash = $('verifyTxHash').value.trim();
    const out = $('verifyResult');
    if (!/^[0-9a-f]{64}$/i.test(hash)) {
      logEvent('Please enter a valid 64-character hexadecimal transaction hash.', 'err');
      return;
    }
    try {
      const tx = await api(`/api/tx/verify/${hash}`);
      out.classList.remove('hidden');
      out.textContent = JSON.stringify(tx, null, 2);
      logEvent(`Verified TX ${shortKey(hash)} on Horizon Testnet (ledger #${tx.ledger}, successful=${tx.successful})`, 'ok');
    } catch (err) {
      out.classList.remove('hidden');
      out.textContent = `Verification error: ${err.message}`;
      logEvent(`TX verification failed: ${err.message}`, 'err');
    }
  });

  $('btnViewContract').addEventListener('click', async () => {
    $('contractModal').classList.remove('hidden');
    try {
      const data = await api('/api/contract/source');
      $('contractSourceCode').textContent = data.source;
    } catch (err) {
      $('contractSourceCode').textContent = `Error loading Soroban source: ${err.message}`;
    }
  });

  $('btnCloseModal').addEventListener('click', () => $('contractModal').classList.add('hidden'));
  $('btnClearLog').addEventListener('click', () => { $('activityLog').innerHTML = ''; });
}

bootstrap();
