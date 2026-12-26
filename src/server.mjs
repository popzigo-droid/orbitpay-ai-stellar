/**
 * OrbitPay AI — Zero-Dependency Node.js HTTP Server & REST API
 * Serves the interactive Orbital Dashboard (`public/`) and live Stellar Testnet API endpoints.
 */

import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OrbitPayEngine } from './engine/orbitEngine.mjs';
import {
  StellarHorizonClient,
  DEFAULT_HORIZON_URL,
  DEFAULT_FRIENDBOT_URL,
  DEFAULT_SOROBAN_RPC_URL
} from './stellar/horizonClient.mjs';
import { TESTNET_NETWORK_PASSPHRASE } from './stellar/txBuilder.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const DOCS_DIR = path.resolve(__dirname, '..', 'docs');
const CONTRACT_FILE = path.resolve(__dirname, '..', 'contracts', 'orbit_escrow', 'src', 'lib.rs');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.rs': 'text/plain; charset=utf-8'
};

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = 256 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new Error('Request payload exceeds 256 KB limit');
    }
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error('Malformed JSON body');
  }
}

export function createAppServer({ engine = null, offlineMode = false } = {}) {
  const orbitEngine = engine || new OrbitPayEngine({
    horizon: new StellarHorizonClient({
      horizonUrl: process.env.STELLAR_HORIZON_URL || DEFAULT_HORIZON_URL,
      friendbotUrl: process.env.STELLAR_FRIENDBOT_URL || DEFAULT_FRIENDBOT_URL,
      sorobanRpcUrl: process.env.STELLAR_SOROBAN_RPC_URL || DEFAULT_SOROBAN_RPC_URL,
      networkPassphrase: process.env.STELLAR_NETWORK_PASSPHRASE || TESTNET_NETWORK_PASSPHRASE,
      offlineMode: offlineMode || process.env.ORBITPAY_OFFLINE_MODE === 'true'
    })
  });

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      const pathname = url.pathname;
      const method = (req.method || 'GET').toUpperCase();

      // --- API Routes ---
      if (pathname === '/api/health' && method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          service: 'OrbitPay AI',
          version: '1.0.0',
          network: orbitEngine.horizon.networkPassphrase,
          mode: orbitEngine.horizon.offlineMode ? 'offline-sandbox' : 'live-testnet',
          timestamp: new Date().toISOString()
        });
      }

      if (pathname === '/api/network/status' && method === 'GET') {
        const status = await orbitEngine.horizon.getNetworkStatus();
        return sendJson(res, 200, status);
      }

      if (pathname === '/api/state' && method === 'GET') {
        return sendJson(res, 200, {
          wallets: orbitEngine.listWallets(),
          summary: orbitEngine.getSummary()
        });
      }

      if (pathname === '/api/proof/live' && method === 'GET') {
        try {
          const proofRaw = await fs.readFile(path.join(DOCS_DIR, 'LIVE_TESTNET_PROOF.json'), 'utf8');
          return sendJson(res, 200, JSON.parse(proofRaw));
        } catch {
          return sendJson(res, 404, { error: 'LIVE_TESTNET_PROOF.json not yet generated. Run npm run verify-testnet.' });
        }
      }

      if (pathname === '/api/contract/source' && method === 'GET') {
        const source = await fs.readFile(CONTRACT_FILE, 'utf8');
        return sendJson(res, 200, {
          file: 'contracts/orbit_escrow/src/lib.rs',
          language: 'rust-soroban-sdk-22',
          lines: source.split(/\r?\n/).length,
          source
        });
      }

      if (pathname === '/api/wallets/generate' && method === 'POST') {
        const body = await readJsonBody(req);
        const wallet = orbitEngine.generateWallet({
          role: body.role || 'client',
          label: body.label || ''
        });
        return sendJson(res, 201, wallet);
      }

      if (pathname === '/api/wallets/fund' && method === 'POST') {
        const body = await readJsonBody(req);
        const result = await orbitEngine.fundWallet(body.publicKey);
        return sendJson(res, 200, result);
      }

      const acctMatch = pathname.match(/^\/api\/wallets\/(G[A-Z2-7]{55})$/);
      if (acctMatch && method === 'GET') {
        const acct = await orbitEngine.getWalletAccount(acctMatch[1]);
        const claimables = await orbitEngine.horizon.listClaimableBalances(acctMatch[1]);
        return sendJson(res, 200, { ...acct, claimableBalances: claimables });
      }

      if (pathname === '/api/escrows/create' && method === 'POST') {
        const body = await readJsonBody(req);
        const escrow = await orbitEngine.createMilestoneEscrow(body);
        return sendJson(res, 201, escrow);
      }

      if (pathname === '/api/escrows/prepare-xdr' && method === 'POST') {
        const body = await readJsonBody(req);
        const prepared = await orbitEngine.prepareUnsignedEscrowXdr(body);
        return sendJson(res, 200, prepared);
      }

      if (pathname === '/api/tx/submit-xdr' && method === 'POST') {
        const body = await readJsonBody(req);
        const submitted = await orbitEngine.submitSignedEnvelopeXdr(body.signedEnvelopeXdr);
        return sendJson(res, 200, submitted);
      }

      const deliverMatch = pathname.match(/^\/api\/escrows\/([a-z0-9_]+)\/deliver$/i);
      if (deliverMatch && method === 'POST') {
        const body = await readJsonBody(req);
        const escrow = orbitEngine.submitDeliverableProof({
          escrowId: deliverMatch[1],
          deliverableOutput: body.deliverableOutput,
          agentSignatureNote: body.agentSignatureNote
        });
        return sendJson(res, 200, escrow);
      }

      const claimMatch = pathname.match(/^\/api\/escrows\/([a-z0-9_]+)\/claim$/i);
      if (claimMatch && method === 'POST') {
        const escrow = await orbitEngine.claimMilestoneEscrow({ escrowId: claimMatch[1] });
        return sendJson(res, 200, escrow);
      }

      const disputeMatch = pathname.match(/^\/api\/escrows\/([a-z0-9_]+)\/dispute$/i);
      if (disputeMatch && method === 'POST') {
        const body = await readJsonBody(req);
        const escrow = orbitEngine.pauseEscrowDispute({
          escrowId: disputeMatch[1],
          reason: body.reason
        });
        return sendJson(res, 200, escrow);
      }

      if (pathname === '/api/streams/quote' && method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, orbitEngine.quoteStreamingUsage(body));
      }

      if (pathname === '/api/streams/pay' && method === 'POST') {
        const body = await readJsonBody(req);
        const payment = await orbitEngine.executeStreamingMicropayment(body);
        return sendJson(res, 201, payment);
      }

      const verifyTxMatch = pathname.match(/^\/api\/tx\/verify\/([0-9a-f]{64})$/i);
      if (verifyTxMatch && method === 'GET') {
        const tx = await orbitEngine.horizon.getTransaction(verifyTxMatch[1]);
        return sendJson(res, 200, tx);
      }

      // --- Static Dashboard Files ---
      if (method === 'GET') {
        const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const safePath = path.resolve(PUBLIC_DIR, rel);
        if (safePath !== PUBLIC_DIR && !safePath.startsWith(PUBLIC_DIR + path.sep)) {
          return sendJson(res, 403, { error: 'Forbidden path' });
        }
        try {
          const data = await fs.readFile(safePath);
          const ext = path.extname(safePath).toLowerCase();
          const headers = {
            'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'strict-origin-when-cross-origin',
            'X-Frame-Options': 'DENY'
          };
          if (ext === '.html') {
            headers['Content-Security-Policy'] = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self' https://horizon-testnet.stellar.org https://soroban-testnet.stellar.org; object-src 'none'; base-uri 'self'; frame-ancestors 'none'";
          }
          res.writeHead(200, headers);
          return res.end(data);
        } catch {
          return sendJson(res, 404, { error: `Not found: ${pathname}` });
        }
      }

      return sendJson(res, 405, { error: `Method ${method} not allowed on ${pathname}` });
    } catch (err) {
      const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 400;
      return sendJson(res, status, {
        error: err.message || 'Internal server error'
      });
    }
  });

  return { server, engine: orbitEngine };
}

// Direct CLI execution guard
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT || 3840);
  const host = process.env.HOST || '127.0.0.1';
  const { server, engine } = createAppServer();
  server.listen(port, host, () => {
    console.log(`[OrbitPay AI] Server running at http://${host}:${port}`);
    console.log(`[OrbitPay AI] Mode: ${engine.horizon.offlineMode ? 'OFFLINE SANDBOX' : 'LIVE STELLAR TESTNET'}`);
    console.log(`[OrbitPay AI] Horizon: ${engine.horizon.horizonUrl}`);
  });
}
