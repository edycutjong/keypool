//! Contract state stored in tenant KV maps (all `visibility: private`, readers = writers = this
//! contract). Map tails are prefixed `kp-`.

use alloc::string::String;
use alloc::vec::Vec;
use serde::{Deserialize, Serialize};

pub const MAP_CONFIG: &str = "kp-config";
pub const MAP_KEYS: &str = "kp-keys";
pub const MAP_POOLS: &str = "kp-pools";
pub const MAP_SEATS: &str = "kp-seats";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Config {
    pub admin_did: String,
    pub org_did: String,
    pub version: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum UpstreamState {
    /// Pool created, no key sealed yet.
    #[serde(rename = "unsealed")]
    Unsealed,
    #[serde(rename = "sealed")]
    Sealed,
    /// The provider answered 401/403: the sealed key no longer works.
    #[serde(rename = "rejected")]
    Rejected,
    /// The fingerprint recomputed from `kp-keys` no longer matches the one stored at sealing.
    #[serde(rename = "fp_mismatch")]
    FpMismatch,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Pool {
    pub id: String,
    pub owner_did: String,
    pub name: String,
    pub upstream_host: String,
    pub base_path: String,
    pub models: Vec<String>,
    pub max_tokens: u64,
    pub cap_tok_month: u64,
    pub cap_req_day: u64,
    pub cap_tok_day: u64,
    pub killed: bool,
    pub fp: Option<String>,
    pub sealed_at: Option<u64>,
    pub upstream_state: UpstreamState,
    /// Seat-agent DIDs, in seat order.
    pub seats: Vec<String>,
    pub created_at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum SeatStatus {
    #[serde(rename = "active")]
    Active,
    #[serde(rename = "revoked")]
    Revoked,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Seat {
    pub pool: String,
    pub agent_did: String,
    pub member_did: String,
    pub idx: u32,
    pub status: SeatStatus,
    pub created_at: u64,
    /// UTC day number (days since epoch) the `*_today` counters belong to.
    pub day: u64,
    pub req_today: u64,
    pub tok_today: u64,
    /// `YYYY-MM` the `tok_month` counter belongs to.
    pub month: String,
    pub tok_month: u64,
    pub tok_total: u64,
    pub calls_ok: u64,
    pub days_active: u64,
    pub last_day: Option<u64>,
    pub replaces: Option<String>,
    pub replaced_by: Option<String>,
}
