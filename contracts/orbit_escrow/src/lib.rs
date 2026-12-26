#![no_std]

//! # OrbitPay AI — Soroban Milestone Escrow Smart Contract
//!
//! Trustless escrow contract built for autonomous AI agent workflows on Stellar Soroban:
//! - Clients deposit SAC-compatible tokens (e.g., native XLM SAC or USDC) into a milestone escrow.
//! - AI agents submit SHA-256 deliverable proof hashes on-chain (`submit_proof`).
//! - Clients release individual milestones (`release_milestone`), transferring exact stroops to the agent.
//! - Either party can pause settlement via `dispute_pause`, resolved by a designated `arbiter` (`resolve_dispute`).
//! - If the agent misses the SLA deadline, the client recovers all remaining locked funds (`refund_expired`).

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, token, Address, BytesN, Env,
    Vec,
};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum EscrowError {
    EscrowNotFound = 1,
    InvalidMilestones = 2,
    InvalidDeadline = 3,
    InvalidAmount = 4,
    EscrowNotActive = 5,
    MilestoneOutOfBounds = 6,
    MilestoneAlreadyPaid = 7,
    ProofRequired = 8,
    DeadlineNotReached = 9,
    NotDisputed = 10,
    Unauthorized = 11,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum EscrowStatus {
    Active,
    Disputed,
    Completed,
    Refunded,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Milestone {
    pub amount: i128,
    pub proof_hash: Option<BytesN<32>>,
    pub released: bool,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EscrowState {
    pub id: u64,
    pub client: Address,
    pub agent: Address,
    pub arbiter: Address,
    pub token: Address,
    pub total_amount: i128,
    pub released_amount: i128,
    pub deadline_ts: u64,
    pub spec_hash: BytesN<32>,
    pub status: EscrowStatus,
    pub milestones: Vec<Milestone>,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    NextId,
    Escrow(u64),
}

const INSTANCE_LIFETIME_THRESHOLD: u32 = 17_280; // ~1 day
const INSTANCE_BUMP_AMOUNT: u32 = 518_400; // ~30 days

#[contract]
pub struct OrbitEscrowContract;

#[contractimpl]
impl OrbitEscrowContract {
    /// Create a new multi-milestone AI agent escrow and lock total token funds into the contract.
    pub fn create_escrow(
        env: Env,
        client: Address,
        agent: Address,
        arbiter: Address,
        token: Address,
        milestone_amounts: Vec<i128>,
        deadline_ts: u64,
        spec_hash: BytesN<32>,
    ) -> Result<u64, EscrowError> {
        client.require_auth();

        if (client == agent) {
            return Err(EscrowError::Unauthorized);
        }
        if milestone_amounts.is_empty() || milestone_amounts.len() > 16 {
            return Err(EscrowError::InvalidMilestones);
        }
        if deadline_ts <= env.ledger().timestamp() {
            return Err(EscrowError::InvalidDeadline);
        }

        let mut total_amount: i128 = 0;
        let mut milestones: Vec<Milestone> = Vec::new(&env);

        for amt in milestone_amounts.iter() {
            if amt <= 0 {
                return Err(EscrowError::InvalidAmount);
            }
            total_amount = total_amount
                .checked_add(amt)
                .ok_or(EscrowError::InvalidAmount)?;
            milestones.push_back(Milestone {
                amount: amt,
                proof_hash: None,
                released: false,
            });
        }

        // Transfer full escrow budget from client to contract custody
        let token_client = token::Client::new(&env, &token);
        token_client.transfer(&client, &env.current_contract_address(), &total_amount);

        let escrow_id: u64 = env
            .storage()
            .instance()
            .get(&DataKey::NextId)
            .unwrap_or(1u64);

        let state = EscrowState {
            id: escrow_id,
            client: client.clone(),
            agent: agent.clone(),
            arbiter,
            token,
            total_amount,
            released_amount: 0,
            deadline_ts,
            spec_hash,
            status: EscrowStatus::Active,
            milestones,
        };

        env.storage()
            .persistent()
            .set(&DataKey::Escrow(escrow_id), &state);
        env.storage()
            .persistent()
            .extend_ttl(&DataKey::Escrow(escrow_id), INSTANCE_LIFETIME_THRESHOLD, INSTANCE_BUMP_AMOUNT);

        env.storage()
            .instance()
            .set(
                &DataKey::NextId,
                &escrow_id.checked_add(1).ok_or(EscrowError::InvalidAmount)?,
            );
        env.storage()
            .instance()
            .extend_ttl(INSTANCE_LIFETIME_THRESHOLD, INSTANCE_BUMP_AMOUNT);

        env.events().publish(
            (symbol_short!("escrow"), symbol_short!("created")),
            (escrow_id, client, agent, total_amount),
        );

        Ok(escrow_id)
    }

    /// AI Agent anchors the SHA-256 cryptographic proof of a completed milestone deliverable.
    pub fn submit_proof(
        env: Env,
        escrow_id: u64,
        milestone_idx: u32,
        proof_hash: BytesN<32>,
    ) -> Result<(), EscrowError> {
        let mut state: EscrowState = env
            .storage()
            .persistent()
            .get(&DataKey::Escrow(escrow_id))
            .ok_or(EscrowError::EscrowNotFound)?;

        state.agent.require_auth();

        if state.status != EscrowStatus::Active {
            return Err(EscrowError::EscrowNotActive);
        }

        let mut milestone = state
            .milestones
            .get(milestone_idx)
            .ok_or(EscrowError::MilestoneOutOfBounds)?;

        if milestone.released {
            return Err(EscrowError::MilestoneAlreadyPaid);
        }

        milestone.proof_hash = Some(proof_hash.clone());
        state.milestones.set(milestone_idx, milestone);

        env.storage()
            .persistent()
            .set(&DataKey::Escrow(escrow_id), &state);
        env.storage().persistent().extend_ttl(
            &DataKey::Escrow(escrow_id),
            INSTANCE_LIFETIME_THRESHOLD,
            INSTANCE_BUMP_AMOUNT,
        );

        env.events().publish(
            (symbol_short!("escrow"), symbol_short!("proof")),
            (escrow_id, milestone_idx, proof_hash),
        );

        Ok(())
    }

    /// Client approves the milestone deliverable proof and atomically transfers funds to the AI Agent.
    pub fn release_milestone(
        env: Env,
        escrow_id: u64,
        milestone_idx: u32,
    ) -> Result<i128, EscrowError> {
        let mut state: EscrowState = env
            .storage()
            .persistent()
            .get(&DataKey::Escrow(escrow_id))
            .ok_or(EscrowError::EscrowNotFound)?;

        state.client.require_auth();

        if state.status != EscrowStatus::Active {
            return Err(EscrowError::EscrowNotActive);
        }

        let mut milestone = state
            .milestones
            .get(milestone_idx)
            .ok_or(EscrowError::MilestoneOutOfBounds)?;

        if milestone.released {
            return Err(EscrowError::MilestoneAlreadyPaid);
        }
        if milestone.proof_hash.is_none() {
            return Err(EscrowError::ProofRequired);
        }

        milestone.released = true;
        let payout = milestone.amount;
        state.milestones.set(milestone_idx, milestone);
        state.released_amount = state
            .released_amount
            .checked_add(payout)
            .ok_or(EscrowError::InvalidAmount)?;

        if state.released_amount >= state.total_amount {
            state.status = EscrowStatus::Completed;
        }

        // Persist updated state before external token transfer (Checks-Effects-Interactions)
        env.storage()
            .persistent()
            .set(&DataKey::Escrow(escrow_id), &state);
        env.storage().persistent().extend_ttl(
            &DataKey::Escrow(escrow_id),
            INSTANCE_LIFETIME_THRESHOLD,
            INSTANCE_BUMP_AMOUNT,
        );

        let token_client = token::Client::new(&env, &state.token);
        token_client.transfer(&env.current_contract_address(), &state.agent, &payout);

        env.events().publish(
            (symbol_short!("escrow"), symbol_short!("released")),
            (escrow_id, milestone_idx, payout),
        );

        Ok(payout)
    }

    /// Either the client or the agent can pause an active escrow for arbitration.
    pub fn dispute_pause(env: Env, escrow_id: u64, caller: Address) -> Result<(), EscrowError> {
        caller.require_auth();

        let mut state: EscrowState = env
            .storage()
            .persistent()
            .get(&DataKey::Escrow(escrow_id))
            .ok_or(EscrowError::EscrowNotFound)?;

        if caller != state.client && caller != state.agent {
            return Err(EscrowError::Unauthorized);
        }
        if state.status != EscrowStatus::Active {
            return Err(EscrowError::EscrowNotActive);
        }

        state.status = EscrowStatus::Disputed;
        env.storage()
            .persistent()
            .set(&DataKey::Escrow(escrow_id), &state);
        env.storage().persistent().extend_ttl(
            &DataKey::Escrow(escrow_id),
            INSTANCE_LIFETIME_THRESHOLD,
            INSTANCE_BUMP_AMOUNT,
        );

        env.events().publish(
            (symbol_short!("escrow"), symbol_short!("disputed")),
            (escrow_id, caller),
        );

        Ok(())
    }

    /// Arbiter resolves a disputed escrow by splitting remaining locked balance between agent and client.
    pub fn resolve_dispute(
        env: Env,
        escrow_id: u64,
        agent_payout: i128,
    ) -> Result<(), EscrowError> {
        let mut state: EscrowState = env
            .storage()
            .persistent()
            .get(&DataKey::Escrow(escrow_id))
            .ok_or(EscrowError::EscrowNotFound)?;

        state.arbiter.require_auth();

        if state.status != EscrowStatus::Disputed {
            return Err(EscrowError::NotDisputed);
        }

        let remaining = state.total_amount - state.released_amount;
        if agent_payout < 0 || agent_payout > remaining {
            return Err(EscrowError::InvalidAmount);
        }

        let client_refund = remaining - agent_payout;
        if agent_payout > 0 {
            state.released_amount = state
                .released_amount
                .checked_add(agent_payout)
                .ok_or(EscrowError::InvalidAmount)?;
        }
        state.status = if client_refund > 0 && agent_payout == 0 {
            EscrowStatus::Refunded
        } else {
            EscrowStatus::Completed
        };

        // Persist updated state before external token transfers
        env.storage()
            .persistent()
            .set(&DataKey::Escrow(escrow_id), &state);
        env.storage().persistent().extend_ttl(
            &DataKey::Escrow(escrow_id),
            INSTANCE_LIFETIME_THRESHOLD,
            INSTANCE_BUMP_AMOUNT,
        );

        let token_client = token::Client::new(&env, &state.token);
        if agent_payout > 0 {
            token_client.transfer(&env.current_contract_address(), &state.agent, &agent_payout);
        }
        if client_refund > 0 {
            token_client.transfer(&env.current_contract_address(), &state.client, &client_refund);
        }

        env.events().publish(
            (symbol_short!("escrow"), symbol_short!("resolved")),
            (escrow_id, agent_payout, client_refund),
        );

        Ok(())
    }

    /// Client reclaims remaining unreleased funds strictly after the SLA deadline has passed.
    pub fn refund_expired(env: Env, escrow_id: u64) -> Result<i128, EscrowError> {
        let mut state: EscrowState = env
            .storage()
            .persistent()
            .get(&DataKey::Escrow(escrow_id))
            .ok_or(EscrowError::EscrowNotFound)?;

        state.client.require_auth();

        if state.status != EscrowStatus::Active {
            return Err(EscrowError::EscrowNotActive);
        }
        if env.ledger().timestamp() < state.deadline_ts {
            return Err(EscrowError::DeadlineNotReached);
        }

        let remaining = state.total_amount - state.released_amount;
        state.status = EscrowStatus::Refunded;

        // Persist state before external token refund transfer
        env.storage()
            .persistent()
            .set(&DataKey::Escrow(escrow_id), &state);
        env.storage().persistent().extend_ttl(
            &DataKey::Escrow(escrow_id),
            INSTANCE_LIFETIME_THRESHOLD,
            INSTANCE_BUMP_AMOUNT,
        );

        if remaining > 0 {
            let token_client = token::Client::new(&env, &state.token);
            token_client.transfer(&env.current_contract_address(), &state.client, &remaining);
        }

        env.events().publish(
            (symbol_short!("escrow"), symbol_short!("refunded")),
            (escrow_id, remaining),
        );

        Ok(remaining)
    }

    /// Read full escrow state and milestone statuses.
    pub fn get_escrow(env: Env, escrow_id: u64) -> Result<EscrowState, EscrowError> {
        env.storage()
            .persistent()
            .get(&DataKey::Escrow(escrow_id))
            .ok_or(EscrowError::EscrowNotFound)
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::{
        testutils::{Address as _, Ledger},
        token::{Client as TokenClient, StellarAssetClient},
        vec, BytesN, Env,
    };

    fn setup_env() -> (
        Env,
        OrbitEscrowContractClient<'static>,
        Address,
        Address,
        Address,
        Address,
    ) {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().with_mut(|li| {
            li.timestamp = 1_760_000_000;
        });

        let contract_id = env.register(OrbitEscrowContract, ());
        let client_api = OrbitEscrowContractClient::new(&env, &contract_id);

        let token_admin = Address::generate(&env);
        let token_contract = env.register_stellar_asset_contract_v2(token_admin);
        let token_id = token_contract.address();

        let client = Address::generate(&env);
        let agent = Address::generate(&env);
        let arbiter = Address::generate(&env);

        StellarAssetClient::new(&env, &token_id).mint(&client, &1_000_000_000);
        (env, client_api, client, agent, arbiter, token_id)
    }

    #[test]
    fn test_milestone_escrow_full_release() {
        let (env, escrow, client, agent, arbiter, token_id) = setup_env();
        let token = TokenClient::new(&env, &token_id);

        let spec = BytesN::from_array(&env, &[0xAA; 32]);
        let proof1 = BytesN::from_array(&env, &[0x11; 32]);
        let proof2 = BytesN::from_array(&env, &[0x22; 32]);

        let id = escrow.create_escrow(
            &client,
            &agent,
            &arbiter,
            &token_id,
            &vec![&env, 250_000_000i128, 150_000_000i128],
            &1_760_003_600,
            &spec,
        );
        assert_eq!(id, 1);
        assert_eq!(token.balance(&client), 600_000_000);

        escrow.submit_proof(&id, &0, &proof1);
        let paid0 = escrow.release_milestone(&id, &0);
        assert_eq!(paid0, 250_000_000);
        assert_eq!(token.balance(&agent), 250_000_000);

        escrow.submit_proof(&id, &1, &proof2);
        let paid1 = escrow.release_milestone(&id, &1);
        assert_eq!(paid1, 150_000_000);
        assert_eq!(token.balance(&agent), 400_000_000);

        let final_state = escrow.get_escrow(&id);
        assert_eq!(final_state.status, EscrowStatus::Completed);
        assert_eq!(final_state.released_amount, 400_000_000);
    }

    #[test]
    fn test_expired_escrow_refund() {
        let (env, escrow, client, agent, arbiter, token_id) = setup_env();
        let token = TokenClient::new(&env, &token_id);
        let spec = BytesN::from_array(&env, &[0xBB; 32]);

        let id = escrow.create_escrow(
            &client,
            &agent,
            &arbiter,
            &token_id,
            &vec![&env, 300_000_000i128],
            &1_760_001_000,
            &spec,
        );

        // Advance ledger past deadline
        env.ledger().with_mut(|li| {
            li.timestamp = 1_760_002_000;
        });

        let refunded = escrow.refund_expired(&id);
        assert_eq!(refunded, 300_000_000);
        assert_eq!(token.balance(&client), 1_000_000_000);
        assert_eq!(escrow.get_escrow(&id).status, EscrowStatus::Refunded);
    }

    #[test]
    fn test_dispute_pause_and_arbiter_split() {
        let (env, escrow, client, agent, arbiter, token_id) = setup_env();
        let token = TokenClient::new(&env, &token_id);
        let spec = BytesN::from_array(&env, &[0xCC; 32]);

        let id = escrow.create_escrow(
            &client,
            &agent,
            &arbiter,
            &token_id,
            &vec![&env, 500_000_000i128],
            &1_760_005_000,
            &spec,
        );

        escrow.dispute_pause(&id, &client);
        assert_eq!(escrow.get_escrow(&id).status, EscrowStatus::Disputed);

        escrow.resolve_dispute(&id, &200_000_000);
        assert_eq!(token.balance(&agent), 200_000_000);
        assert_eq!(token.balance(&client), 800_000_000);
        assert_eq!(escrow.get_escrow(&id).status, EscrowStatus::Completed);
    }
}
