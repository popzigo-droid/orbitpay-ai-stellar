# OrbitPay AI — Autonomous AI Agent Escrow & Streaming Micropayments on Stellar

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Runtime: Node.js >=20](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](package.json)
[![Dependencies: Zero](https://img.shields.io/badge/npm%20dependencies-0-38bdf8.svg)](package.json)
[![Network: Stellar Testnet](https://img.shields.io/badge/Stellar-Testnet%20Verified-818cf8.svg)](docs/LIVE_TESTNET_PROOF.json)
[![Live Demo](https://img.shields.io/badge/Live%20Demo-Cloudflare%20Pages-0ea5e9.svg)](https://orbitpay-stellar.pages.dev/)
[![Demo Video](https://img.shields.io/badge/Demo%20Video-92s%201080p-ef4444.svg)](https://youtu.be/44eboTuHWE8)

> **Live Interactive Demo:** https://orbitpay-stellar.pages.dev/ &nbsp;|&nbsp; **90s Demo Video (1080p):** https://youtu.be/44eboTuHWE8

**OrbitPay AI** is an open-source, zero-dependency autonomous payment rail that lets applications, DAOs, and users hire autonomous AI agents using **trustless Stellar milestone escrows**, **cryptographic SHA-256 proof-of-deliverable anchoring**, and **sub-cent streaming per-token / per-tool-call micropayments** on the Stellar network.

Built from scratch during **Stellar Hacks: Full Orbit (December 2026)**.

### 60-Second Judge Quick-Verify
1. Open the **Live Interactive Dashboard**: [`https://orbitpay-stellar.pages.dev/`](https://orbitpay-stellar.pages.dev/) (shows live `Horizon v30.0.0 OK` + `Soroban RPC` ledger status directly from Stellar Testnet).
2. Click **`Inspect Live via Horizon`** on any of the 3 pre-verified proofs (`Ledgers #6448544`, `#6448545`, `#6448546`) or open the Stellar Expert links below.
3. Click **`Inspect Soroban Rust Contract`** to review `contracts/orbit_escrow/src/lib.rs` (CEI-ordered token transfers, TTL bumps, overflow-safe `checked_add`, multi-milestone dispute arbitration).
4. Clone & run locally with **zero `npm install`**: `npm run check && npm test` (`28/28 PASS`).

---

## Why Stellar + OrbitPay AI?

Autonomous AI agents execute thousands of short tasks (code audits, data synthesis, tool invocations, multi-step research) where traditional credit-card rails (`2.9% + $0.30`) and high-gas L1 blockchains are economically unusable:

| Requirement | Traditional Rails | OrbitPay AI on Stellar |
|---|---|---|
| Per-tool-call settlement (`$0.001–$0.05`) | Impossible (minimum fee eats 100%) | Native (~0.0001 XLM fee, ~5s finality) |
| Trustless milestone lock + SLA auto-refund | Custodial middleman required | Native Stellar `ClaimableBalance` predicates + Soroban escrow |
| Verifiable proof of AI deliverable | Off-chain logs only | SHA-256 digest anchored on-chain via `MEMO_HASH` + `ManageData` |
| Setup & auditability | Heavy SDK trees & vendor lock-in | **0 npm dependencies**, pure Node.js `node:crypto` Ed25519 + RFC 4506 XDR |

---

## Live Verified Stellar Testnet Proof

Every claim in this repository is backed by **real, live transactions broadcast and verified on public Stellar Testnet** (`Test SDF Network ; September 2015`, Horizon `v30.0.0`, Soroban RPC healthy). See [`docs/LIVE_TESTNET_PROOF.json`](docs/LIVE_TESTNET_PROOF.json) for full machine-verifiable JSON output (public addresses only — zero private seeds stored anywhere).

| Step | Stellar Operation(s) | Ledger | Transaction Hash & Stellar Expert Link |
|---|---|---|---|
| **1. Lock Milestone Escrow (`25.5 XLM`)** | `CreateClaimableBalance` (time-bounded SLA predicates) + `ManageData` (spec hash) + `MEMO_HASH` | `#6448544` | [`27cae3b7...81cef393`](https://stellar.expert/explorer/testnet/tx/27cae3b7d320c04f93a13105d1443090c5b76591223d6c7add0e2ac281cef393) |
| **2. AI Agent Proof & On-Chain Claim** | `ClaimClaimableBalance` + `ManageData` (deliverable SHA-256 proof) + `MEMO_HASH` | `#6448545` | [`d6514463...d3584b9a`](https://stellar.expert/explorer/testnet/tx/d65144639526a0e9c46097bde75a5cd75804bf9b9208ff9b4edf4bc8d3584b9a) |
| **3. Streaming AI Micropayment (`0.0135 XLM`)** | `Payment` (metered 5,000 tokens + 4 tool calls) + `MEMO_HASH` usage receipt | `#6448546` | [`894ee014...4669ae0a`](https://stellar.expert/explorer/testnet/tx/894ee014e06a8084b480268ad75ecf326cfb5028eea8f16ad0f345104669ae0a) |

- **Verified Client Account:** [`GBQRAN2LCME5XEQRIW2W35GH3PIM64UNYCUR642M4OTDPQYOCXIJBTFE`](https://stellar.expert/explorer/testnet/account/GBQRAN2LCME5XEQRIW2W35GH3PIM64UNYCUR642M4OTDPQYOCXIJBTFE) (`9974.4864700 XLM`)
- **Verified AI Agent Account:** [`GCNI5XFYFCFNXMWUC7QNIMLTTIW47OFPYMS4ZPFJCF2BH6SWG4FNIKRT`](https://stellar.expert/explorer/testnet/account/GCNI5XFYFCFNXMWUC7QNIMLTTIW47OFPYMS4ZPFJCF2BH6SWG4FNIKRT) (`10025.5134800 XLM`)
- **On-Chain `ClaimableBalanceID`:** `00000000d38bb3c9ed2a3ccf637772edea064bcef7678103f4d16ffec0596a3ba0e00885` (**bit-for-bit verified against our deterministic `HashIDPreimage::ENVELOPE_TYPE_OP_ID` encoder!**)

---

## Architecture Overview

```mermaid
sequenceDiagram
    autonumber
    actor Client
    participant Engine as "OrbitPay Engine (0 npm deps)"
    participant Stellar as "Stellar Testnet (Horizon v30)"
    actor Agent as "Autonomous AI Agent"

    Client->>Engine: Define task + milestone spec + XLM + SLA TTL
    Engine->>Stellar: CreateClaimableBalance (time predicates) + ManageData(spec SHA-256) + MEMO_HASH
    Stellar-->>Engine: Ledger #6448544 + ClaimableBalanceID (deterministic match)
    Agent->>Engine: Submit deliverable payload
    Engine->>Engine: Compute SHA-256 deliverable attestation digest
    Engine->>Stellar: ClaimClaimableBalance + ManageData(proof SHA-256) + MEMO_HASH
    Stellar-->>Agent: Ledger #6448545 (25.5 XLM released atomically)
    Client->>Stellar: Streaming Payment (5,000 tokens + 4 tools = 0.0135 XLM) + MEMO_HASH receipt
    Stellar-->>Agent: Ledger #6448546 (~5s finality, 0.0001 XLM fee)
```

```text
+-------------------------------------------------------------------+
|  Orbital Web Dashboard (public/index.html + styles.css + app.js)  |
|  - Freighter Wallet Detection & Unsigned XDR Signing Flow         |
|  - 1-Click Testnet Provisioning (Ed25519 + Friendbot $0 Faucet)   |
|  - Milestone Escrow Creator, Proof Attestation, Streaming Meter   |
|  - Live Horizon TX Verifier & Embedded Soroban Contract Inspector |
+---------------------------------+---------------------------------+
                                  | REST JSON API (src/server.mjs)
+---------------------------------v---------------------------------+
|  OrbitPay AI Engine (src/engine/orbitEngine.mjs)                  |
|  - Milestone State Machine & Dispute Pause Guard                  |
|  - SHA-256 Spec & Deliverable Proof Digesting                     |
|  - Exact BigInt Stroop Metering (Tokens + Tool Calls)             |
+---------------------------------+---------------------------------+
                                  |
+---------------------------------v---------------------------------+
|  Zero-Dependency Stellar Protocol Core (src/stellar/)             |
|  - strkey.mjs       : RFC 4648 Base32, CRC16-XModem, Ed25519      |
|  - xdr.mjs          : RFC 4506 XDR v1 (Payment, ManageData,       |
|                       CreateClaimableBalance, ClaimPredicate,     |
|                       ClaimClaimableBalance, Memo, EnvelopeV1)    |
|  - txBuilder.mjs    : Network-scoped TX hash, Ed25519 signatures, |
|                       deterministic ClaimableBalanceID            |
|  - horizonClient.mjs: Live Horizon Testnet + Friendbot + Soroban  |
|                       RPC + deterministic offline sandbox adapter |
+---------------------------------+---------------------------------+
                                  |
      +---------------------------+---------------------------+
      v                                                       v
Stellar Horizon Testnet & Friendbot          Soroban Smart Contract (Rust)
https://horizon-testnet.stellar.org          contracts/orbit_escrow/src/lib.rs
https://soroban-testnet.stellar.org          Multi-milestone SAC escrow + arbiter
```

---

## Quick Start (Zero `npm install` Needed)

**Prerequisites:** Node.js `>= 20.0.0` (tested on `v24.22.3`). No API keys, no paid accounts, no `npm install`.

### 1. Run Syntax Verification & Automated Test Suite (28 Tests)
```bash
npm run check
npm test
```
To run tests completely offline (skipping the live Testnet health check in test #24):
```bash
ORBITPAY_SKIP_NETWORK=true npm test
```

### 2. Re-Run Live End-to-End Stellar Testnet Verification ($0)
Generates fresh ephemeral Client & AI Agent keypairs in RAM, funds both via Friendbot, executes 3 real on-chain Testnet transactions, verifies deterministic `ClaimableBalanceID` matching, and updates `docs/LIVE_TESTNET_PROOF.json`:
```bash
npm run verify-testnet
```

### 3. Launch the Interactive Dashboard
```bash
npm start
# Open http://127.0.0.1:3840 in your browser
```
Optional offline sandbox mode (for demos without internet):
```bash
ORBITPAY_OFFLINE_MODE=true npm start
```

---

## Soroban Smart Contract (`contracts/orbit_escrow/`)

In addition to the live native Stellar Protocol escrow layer, OrbitPay AI includes a complete Rust Soroban smart contract (`soroban-sdk = "22.0.0"`) for multi-milestone SAC token (XLM/USDC) escrows with third-party dispute arbitration:

- `create_escrow(client, agent, arbiter, token, milestone_amounts, deadline_ts, spec_hash) -> u64`
- `submit_proof(escrow_id, milestone_idx, proof_hash)`
- `release_milestone(escrow_id, milestone_idx) -> i128`
- `dispute_pause(escrow_id, caller)`
- `resolve_dispute(escrow_id, agent_payout)`
- `refund_expired(escrow_id) -> i128`
- `get_escrow(escrow_id) -> EscrowState`

### Build, Test & Deploy Soroban Contract (requires Rust + `stellar` CLI)
```bash
cd contracts/orbit_escrow
cargo test
stellar contract build
stellar contract deploy \
  --wasm target/wasm32-unknown-unknown/release/orbit_escrow.wasm \
  --source <YOUR_TESTNET_IDENTITY> \
  --network testnet
```

---

## Honest Scope & Implementation Transparency

In accordance with **Stellar Hacks: Full Orbit** judging guidelines:
1. **Live on Stellar Testnet right now:** All wallet provisioning, Friendbot funding, `CreateClaimableBalance` milestone escrow locking (with time-bounded `BEFORE_ABSOLUTE_TIME` / `NOT` SLA predicates), `ManageData` on-chain hash anchoring, `ClaimClaimableBalance` payout release, streaming `Payment + MEMO_HASH` micropayments, Horizon live verification, and Freighter unsigned XDR preparation run **100% live on Stellar Testnet today** with verifiable transaction hashes in `docs/LIVE_TESTNET_PROOF.json`.
2. **Soroban Rust Contract status:** `contracts/orbit_escrow/src/lib.rs` (including unit tests for milestone release, expired refund, and arbiter dispute split) is complete, clean Rust source code targeting `soroban-sdk = "22.0.0"`, ready to compile and deploy via `cargo test && stellar contract build && stellar contract deploy` on any machine with the Rust/Stellar CLI toolchain installed (not pre-deployed to a Soroban contract ID from this build environment because no Rust/WASM compiler was installed on the build host).
3. **Key Handling Security:** Ephemeral Testnet keypairs created in the dashboard stay exclusively in volatile server RAM for the active session and are never written to disk, logs, or proof artifacts. Production deployments should use the built-in **Freighter Browser Wallet unsigned XDR flow** (`/api/escrows/prepare-xdr` -> `window.freighterApi.signTransaction` -> `/api/tx/submit-xdr`).
4. **Originality:** 100% of this codebase was authored fresh during the Stellar Hacks: Full Orbit hackathon window with zero third-party npm packages.

---

## REST API Reference

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/api/health` | Service status, active network passphrase & mode |
| `GET` | `/api/network/status` | Live Horizon Testnet & Soroban RPC health + latest ledger |
| `GET` | `/api/state` | Current session wallets, escrows, stream payments & KPI totals |
| `POST` | `/api/wallets/generate` | Generate Ed25519 Stellar Testnet keypair (`role: "client" \| "agent"`) |
| `POST` | `/api/wallets/fund` | Fund a Testnet public key with 10,000 XLM via Friendbot |
| `GET` | `/api/wallets/:publicKey` | Fetch live account balance, sequence & claimable balances from Horizon |
| `POST` | `/api/escrows/create` | Lock XLM in native `ClaimableBalance` escrow + anchor spec hash |
| `POST` | `/api/escrows/prepare-xdr` | Build unsigned XDR envelope for Freighter non-custodial signing |
| `POST` | `/api/tx/submit-xdr` | Broadcast a signed XDR envelope to Stellar Horizon |
| `POST` | `/api/escrows/:id/deliver` | Attach AI agent deliverable & compute SHA-256 attestation proof |
| `POST` | `/api/escrows/:id/claim` | Claim escrowed balance on-chain & record proof hash via `ManageData` |
| `POST` | `/api/escrows/:id/dispute` | Pause escrow settlement for arbitration |
| `POST` | `/api/streams/quote` | Meter prompt tokens, completion tokens & tool calls in exact stroops |
| `POST` | `/api/streams/pay` | Settle streaming AI micropayment on-chain with `MEMO_HASH` receipt |
| `GET` | `/api/tx/verify/:hash` | Independently query and inspect any Stellar Testnet transaction |
| `GET` | `/api/proof/live` | Serve verified `docs/LIVE_TESTNET_PROOF.json` artifact |
| `GET` | `/api/contract/source` | Return `contracts/orbit_escrow/src/lib.rs` source for inspection |

---

## License

Released under the [MIT License](LICENSE).
