//! Contract state stored in tenant KV maps (all `visibility: private`, readers = writers = this
//! contract). Map tails are prefixed `kp-`.

use alloc::string::String;
use alloc::vec::Vec;
use serde::{Deserialize, Serialize};

pub const MAP_CONFIG: &str = "kp-config";
pub const MAP_KEYS: &str = "kp-keys";
pub const MAP_POOLS: &str = "kp-pools";
pub const MAP_SEATS: &str = "kp-seats";
pub const MAP_INVITES: &str = "kp-invites";
pub const MAP_TICKETS: &str = "kp-tickets";
pub const MAP_ENROLL: &str = "kp-enroll";
/// `kp-index/pools`: every pool id, in creation order. Keypool does not import the host KV `scan`,
/// so `seat-export` walks this list.
pub const MAP_INDEX: &str = "kp-index";
/// Revocation markers, written ONLY by lifecycle actions (revoke, re-issue, the lost-response
/// re-mint) and never by the hot path. `seat:<agent>` = that seat is checked out; `member:<pool>:<did>`
/// = that member's enrollment is closed until a re-issue reopens it. The seat and enrollment
/// documents also carry the state, but `chat` and `begin-join` rewrite those whole documents, so
/// under last-writer-wins a revoke landing mid-call could be overwritten (a2a r04). A marker cannot be.
pub const MAP_REVOKED: &str = "kp-revoked";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Config {
    pub admin_did: String,
    pub org_did: String,
    pub version: String,
    /// Seats Keypool will ever mint across all pools (each is funded from the org).
    #[serde(default = "default_max_seats")]
    pub max_seats: u32,
    /// Credits an owner may top up per pool, in total.
    #[serde(default = "default_max_pool_topup")]
    pub max_pool_topup: u64,
    /// Credits all owners together may top up.
    #[serde(default = "default_max_total_topup")]
    pub max_total_topup: u64,
}

pub fn default_max_total_topup() -> u64 {
    20_000
}

pub fn default_max_seats() -> u32 {
    300
}

pub fn default_max_pool_topup() -> u64 {
    2_000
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
    /// Credits topped up through `note-topup` (bounded by `Config.max_pool_topup`).
    #[serde(default)]
    pub topped_up: u64,
    /// Fresh joins between begin-join and bind-seat (they hold a slot against the seat limit).
    #[serde(default)]
    pub reserved: u32,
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
    /// Masked email (`r***@gmail.com`) or a typed name; owner-only, never exported or logged.
    #[serde(default)]
    pub member_label: String,
    /// The seat API key's 16-hex key id (T3 documents it as safe to log); never the key itself.
    #[serde(default)]
    pub key_id: String,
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

/// An invite link's record. Stored under `sha256(code)` so the KV never holds a usable code.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Invite {
    pub pool: String,
    pub exp: u64,
    pub seats_left: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Role {
    #[serde(rename = "owner")]
    Owner,
    #[serde(rename = "member")]
    Member,
}

/// A one-time sign-in ticket: the DID is host-stamped by the call that wrote it, so the API learns
/// who is signing in from the contract, never from a request body. Stored under `sha256(nonce)`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Ticket {
    pub did: String,
    pub pool: Option<String>,
    pub role: Role,
    pub exp: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum EnrollState {
    #[serde(rename = "claimed")]
    Claimed,
    #[serde(rename = "minting")]
    Minting,
    #[serde(rename = "bound")]
    Bound,
    #[serde(rename = "revoked")]
    Revoked,
}

/// One member's enrollment in one pool: `kp-enroll/<pool>:<member_did>`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Enrollment {
    pub state: EnrollState,
    pub agent_did: Option<String>,
    pub started_at: Option<u64>,
    pub minted_at: Option<u64>,
    pub delivered: bool,
    pub remints: u32,
    /// The revoked seat whose day/month counters the next seat inherits (re-issue, lost response).
    pub replaces: Option<String>,
    /// Agents the API must `deleteAgent` before minting again; kept until `record-agent` proves the
    /// API got past the deletes, so a failed delete is re-listed on the next attempt.
    #[serde(default)]
    pub pending_delete: Vec<String>,
    /// This enrollment holds one of the pool's reserved slots (a fresh join in progress).
    #[serde(default)]
    pub reserved: bool,
}
