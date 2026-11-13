//! Seat lifecycle: invites, sign-in tickets, the join state machine (claim → mint → bind →
//! deliver), revoke / re-issue, owner controls, and the read-only views (`seat-status`,
//! `seat-export`).
//!
//! Identity rule (I5): every stored `member_did` / `owner_did` comes from the host-stamped caller,
//! directly or through a ticket the caller wrote. The admin (our API) relays a member's or an
//! owner's action with `acting_did` taken from a session minted from such a ticket, and every
//! function re-checks that `acting_did` against the stored record.

use alloc::format;
use alloc::string::{String, ToString};
use alloc::vec::Vec;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::handlers::{caller, config, get, load_pool, parse, put, require_owner};
use crate::host::Host;
use crate::model::*;
use crate::policy;

pub const TICKET_TTL_SECS: u64 = 300;
pub const INVITE_TTL_DEFAULT_H: u64 = 72;
pub const INVITE_TTL_MAX_H: u64 = 168;
pub const INVITE_SEATS_DEFAULT: u32 = 10;
pub const INVITE_SEATS_MAX: u32 = 50;
/// A `minting` enrollment older than this is a crashed join and may restart.
pub const MINT_STALE_SECS: u64 = 120;
/// Fresh seats per pool (the seat history, including replaced ones, counts against it).
pub const MAX_POOL_SEATS: usize = 60;
/// Hard bound on a pool's seat history: re-issues and the lost-response re-mint refuse past it
/// (before anything is revoked), so `chat`'s per-call walk over the pool's seats stays bounded.
pub const MAX_POOL_HISTORY: usize = 90;

pub fn enroll_key(pool: &str, member: &str) -> String {
    format!("{pool}:{member}")
}

fn sha_hex(b: &[u8]) -> String {
    hex::encode(Sha256::digest(b))
}

fn ok(v: Value) -> Result<Vec<u8>, String> {
    serde_json::to_vec(&v).map_err(|e| e.to_string())
}

fn require_admin(h: &mut dyn Host) -> Result<Config, String> {
    let cfg = config(h)?;
    if caller(h)? != cfg.admin_did {
        return Err("forbidden: admin only".into());
    }
    Ok(cfg)
}

fn valid_did(d: &str) -> Result<(), String> {
    let ok = d.len() <= 128 && d.starts_with("did:") && d.bytes().all(|b| b.is_ascii_graphic());
    if ok { Ok(()) } else { Err("bad DID".into()) }
}

/// A random secret the caller made (invite code or ticket nonce): 22-128 URL-safe chars.
fn valid_secret(s: &str) -> Result<(), String> {
    let ok = (22..=128).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    if ok { Ok(()) } else { Err("secret must be 22-128 URL-safe characters".into()) }
}

fn valid_hash(s: &str) -> Result<(), String> {
    let ok = s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
    if ok { Ok(()) } else { Err("nonce_hash must be 64 lowercase hex (sha256 of the nonce)".into()) }
}

fn write_ticket(h: &mut dyn Host, nonce_hash: &str, did: String, pool: Option<String>, role: Role) -> Result<u64, String> {
    valid_hash(nonce_hash)?;
    if get::<Ticket>(h, MAP_TICKETS, nonce_hash)?.is_some() {
        return Err("ticket exists: use a fresh nonce".into());
    }
    let exp = h.now_secs() + TICKET_TTL_SECS;
    put(h, MAP_TICKETS, nonce_hash, &Ticket { did, pool, role, exp })?;
    Ok(exp)
}

fn load_enroll(h: &mut dyn Host, pool: &str, member: &str) -> Result<Option<Enrollment>, String> {
    get(h, MAP_ENROLL, &enroll_key(pool, member))
}

fn save_enroll(h: &mut dyn Host, pool: &str, member: &str, e: &Enrollment) -> Result<(), String> {
    put(h, MAP_ENROLL, &enroll_key(pool, member), e)
}

pub(crate) fn seat_marker(agent: &str) -> String {
    format!("seat:{agent}")
}

fn member_marker(pool: &str, member: &str) -> String {
    format!("member:{pool}:{member}")
}

/// True when a lifecycle action has checked this seat out (see `MAP_REVOKED`).
pub(crate) fn seat_revoked(h: &mut dyn Host, agent: &str) -> Result<bool, String> {
    let map = h.map(MAP_REVOKED);
    Ok(h.kv_get(&map, seat_marker(agent).as_bytes())?.is_some())
}

fn member_closed(h: &mut dyn Host, pool: &str, member: &str) -> Result<bool, String> {
    let map = h.map(MAP_REVOKED);
    Ok(h.kv_get(&map, member_marker(pool, member).as_bytes())?.is_some())
}

fn mark(h: &mut dyn Host, key: &str) -> Result<(), String> {
    let map = h.map(MAP_REVOKED);
    let now = h.now_secs();
    h.kv_put(&map, key.as_bytes(), now.to_string().as_bytes())
}

fn load_seat(h: &mut dyn Host, agent: &str) -> Result<Seat, String> {
    get(h, MAP_SEATS, agent)?.ok_or_else(|| "unknown seat".to_string())
}

// ---- invites + tickets ------------------------------------------------------------------------

#[derive(Deserialize)]
struct OpenInviteIn {
    pool: String,
    /// The random code the owner's browser made; only its sha256 is stored.
    code: String,
    seats: Option<u32>,
    ttl_hours: Option<u64>,
    acting_did: Option<String>,
}

/// Owner: a link that lets up to `seats` people claim a seat for `ttl_hours` (default 10 / 72 h).
pub fn open_invite(h: &mut dyn Host, input: &[u8]) -> Result<Vec<u8>, String> {
    let i: OpenInviteIn = parse(input, "open-invite")?;
    let pool = load_pool(h, &i.pool)?;
    require_owner(h, &pool, i.acting_did.as_deref())?;
    valid_secret(&i.code).map_err(|e| format!("open-invite: {e}"))?;
    let seats = i.seats.unwrap_or(INVITE_SEATS_DEFAULT);
    let ttl = i.ttl_hours.unwrap_or(INVITE_TTL_DEFAULT_H);
    if seats == 0 || seats > INVITE_SEATS_MAX || ttl == 0 || ttl > INVITE_TTL_MAX_H {
        return Err(format!("open-invite: seats 1-{INVITE_SEATS_MAX}, ttl 1-{INVITE_TTL_MAX_H} h"));
    }
    let key = sha_hex(i.code.as_bytes());
    if get::<Invite>(h, MAP_INVITES, &key)?.is_some() {
        return Err("open-invite: code already used".into());
    }
    let exp = h.now_secs() + ttl * 3600;
    put(h, MAP_INVITES, &key, &Invite { pool: pool.id.clone(), exp, seats_left: seats })?;
    ok(json!({"ok": true, "pool": pool.id, "exp": exp, "seats": seats}))
}

#[derive(Deserialize)]
struct ClaimIn {
    code: String,
    nonce_hash: String,
}

/// Any signed-in DID with a live invite code: records its enrollment and a member ticket.
pub fn claim_seat(h: &mut dyn Host, input: &[u8]) -> Result<Vec<u8>, String> {
    let i: ClaimIn = parse(input, "claim-seat")?;
    let me = caller(h)?;
    valid_secret(&i.code).map_err(|e| format!("claim-seat: {e}"))?;
    let key = sha_hex(i.code.as_bytes());
    let Some(mut inv) = get::<Invite>(h, MAP_INVITES, &key)? else {
        return ok(json!({"ok": false, "status": 404, "code": "keypool_invite_unknown", "message": "this invite link is not valid"}));
    };
    let now = h.now_secs();
    if now >= inv.exp {
        return ok(json!({"ok": false, "status": 410, "code": "keypool_invite_expired", "message": "this invite link has expired; ask the owner for a new one"}));
    }
    if load_enroll(h, &inv.pool, &me)?.is_some() {
        return ok(json!({"ok": false, "status": 409, "code": "keypool_already_enrolled", "message": "you already hold a place in this pool; sign in instead"}));
    }
    if inv.seats_left == 0 {
        return ok(json!({"ok": false, "status": 410, "code": "keypool_invite_full", "message": "every seat on this invite is taken"}));
    }
    inv.seats_left -= 1;
    put(h, MAP_INVITES, &key, &inv)?;
    let e = Enrollment { state: EnrollState::Claimed, agent_did: None, started_at: None, minted_at: None, delivered: false, remints: 0, replaces: None, pending_delete: Vec::new(), reserved: false };
    save_enroll(h, &inv.pool, &me, &e)?;
    let exp = write_ticket(h, &i.nonce_hash, me, Some(inv.pool.clone()), Role::Member)?;
    ok(json!({"ok": true, "pool": inv.pool, "ticket_exp": exp}))
}

#[derive(Deserialize)]
struct TicketIn {
    pool: Option<String>,
    nonce_hash: String,
}

/// Owner sign-in. With `pool`, the caller must own it; without, the ticket only proves the DID
/// (a new owner who is about to create a pool).
pub fn owner_ticket(h: &mut dyn Host, input: &[u8]) -> Result<Vec<u8>, String> {
    let i: TicketIn = parse(input, "owner-ticket")?;
    let me = caller(h)?;
    if let Some(p) = &i.pool {
        let pool = load_pool(h, p)?;
        if pool.owner_did != me {
            return Err("forbidden: caller is not the pool owner".into());
        }
    }
    let exp = write_ticket(h, &i.nonce_hash, me, i.pool, Role::Owner)?;
    ok(json!({"ok": true, "ticket_exp": exp}))
}

/// Returning member sign-in (no invite): the caller must already hold an enrollment in `pool`.
pub fn member_ticket(h: &mut dyn Host, input: &[u8]) -> Result<Vec<u8>, String> {
    let i: TicketIn = parse(input, "member-ticket")?;
    let me = caller(h)?;
    let pool = i.pool.ok_or("member-ticket: pool required")?;
    if load_enroll(h, &pool, &me)?.is_none() {
        return Err("forbidden: no enrollment in this pool".into());
    }
    let exp = write_ticket(h, &i.nonce_hash, me, Some(pool), Role::Member)?;
    ok(json!({"ok": true, "ticket_exp": exp}))
}

#[derive(Deserialize)]
struct RedeemIn {
    nonce: String,
}

/// Admin: one-time read + delete of a ticket by its nonce.
pub fn redeem_ticket(h: &mut dyn Host, input: &[u8]) -> Result<Vec<u8>, String> {
    let i: RedeemIn = parse(input, "redeem-ticket")?;
    require_admin(h)?;
    valid_secret(&i.nonce).map_err(|e| format!("redeem-ticket: {e}"))?;
    let key = sha_hex(i.nonce.as_bytes());
    let Some(t) = get::<Ticket>(h, MAP_TICKETS, &key)? else {
        return ok(json!({"ok": false, "status": 401, "code": "keypool_ticket_unknown"}));
    };
    let map = h.map(MAP_TICKETS);
    h.kv_delete(&map, key.as_bytes())?;
    if h.now_secs() >= t.exp {
        return ok(json!({"ok": false, "status": 401, "code": "keypool_ticket_expired"}));
    }
    ok(json!({"ok": true, "did": t.did, "pool": t.pool, "role": t.role}))
}

// ---- join state machine -----------------------------------------------------------------------

#[derive(Deserialize)]
struct JoinIn {
    pool: String,
    acting_did: String,
}

/// Admin for the member (`acting_did`): claimed → minting. Restarts a crashed join (minting older
/// than 2 min) and allows ONE lost-response re-mint (bound, undelivered, remints = 0). Returns the
/// agents the API must `deleteAgent` (the crashed or undelivered one).
pub fn begin_join(h: &mut dyn Host, input: &[u8]) -> Result<Vec<u8>, String> {
    let i: JoinIn = parse(input, "begin-join")?;
    let cfg = require_admin(h)?;
    valid_did(&i.acting_did)?;
    let mut pool = load_pool(h, &i.pool)?;
    let now = h.now_secs();
    let Some(mut e) = load_enroll(h, &pool.id, &i.acting_did)? else {
        return ok(json!({"ok": false, "status": 403, "code": "keypool_not_enrolled", "message": "open the invite link first"}));
    };
    if pool.killed {
        return ok(json!({"ok": false, "status": 403, "code": "keypool_pool_paused", "message": "the pool owner has paused this pool"}));
    }
    if member_closed(h, &pool.id, &i.acting_did)? {
        return ok(json!({"ok": false, "status": 403, "code": "keypool_seat_revoked", "message": "the owner checked out your seat"}));
    }
    // Which kind of mint this is decides the budget checks. A fresh join reserves a pool slot and a
    // global seat here. A re-issue already reserved its global seat (and checked the history bound)
    // when the owner re-issued. The one lost-response re-mint checks both bounds below, before it
    // revokes anything. Replacements never take a fresh pool slot.
    let mut fresh = false;
    let counts: bool;
    let minted: u32 = get(h, MAP_INDEX, "seats_minted")?.unwrap_or(0);
    match e.state {
        EnrollState::Claimed => {
            fresh = e.replaces.is_none();
            counts = fresh;
        }
        // MINT_STALE_SECS (120 s) is longer than the API route's maxDuration (60 s), so the crashed
        // attempt's worker is gone and cannot record into this new attempt.
        EnrollState::Minting if now.saturating_sub(e.started_at.unwrap_or(0)) >= MINT_STALE_SECS => {
            // The restart funds another agent, so it takes another unit of the global seat budget
            // like every funded mint (a2a r03); the crashed attempt's slot reservation is reused.
            if minted >= cfg.max_seats {
                return ok(json!({"ok": false, "status": 503, "code": "keypool_capacity", "message": "Keypool has reached its testnet seat budget; ask the Keypool team"}));
            }
            if let Some(a) = e.agent_did.take() {
                e.pending_delete.push(a);
            }
            counts = true;
        }
        EnrollState::Minting => {
            return ok(json!({"ok": false, "status": 409, "code": "keypool_join_in_progress", "message": "a join is already in progress; wait a minute"}));
        }
        EnrollState::Bound if !e.delivered && e.remints == 0 => {
            if minted >= cfg.max_seats || pool.seats.len() >= MAX_POOL_HISTORY {
                return ok(json!({"ok": false, "status": 503, "code": "keypool_capacity", "message": "no room to re-mint this seat; ask the pool owner to re-issue it later"}));
            }
            let old = e.agent_did.take().ok_or("bound enrollment without agent")?;
            let mut s = load_seat(h, &old)?;
            s.status = SeatStatus::Revoked;
            put(h, MAP_SEATS, &old, &s)?;
            mark(h, &seat_marker(&old))?;
            e.replaces = Some(old.clone());
            e.remints = 1;
            e.pending_delete.push(old);
            counts = true;
        }
        EnrollState::Bound => {
            return ok(json!({"ok": false, "status": 409, "code": "keypool_already_joined", "message": "your seat key was already delivered; ask the owner to re-issue it"}));
        }
        EnrollState::Revoked => {
            return ok(json!({"ok": false, "status": 403, "code": "keypool_seat_revoked", "message": "the owner checked out your seat"}));
        }
    }
    if fresh {
        if pool.seats.len() + pool.reserved as usize >= MAX_POOL_SEATS {
            return ok(json!({"ok": false, "status": 409, "code": "keypool_pool_full", "message": "this pool has reached its seat limit"}));
        }
        if minted >= cfg.max_seats {
            return ok(json!({"ok": false, "status": 503, "code": "keypool_capacity", "message": "Keypool has reached its testnet seat budget; ask the Keypool team"}));
        }
        pool.reserved += 1;
        e.reserved = true;
        put(h, MAP_POOLS, &pool.id.clone(), &pool)?;
    }
    if counts {
        // Every funded mint counts ("seats ever started"), reserved here so concurrent joins cannot
        // overshoot the budget between this check and bind-seat.
        put(h, MAP_INDEX, "seats_minted", &(minted + 1))?;
    }
    e.state = EnrollState::Minting;
    e.started_at = Some(now);
    e.minted_at = None;
    e.delivered = false;
    save_enroll(h, &pool.id, &i.acting_did, &e)?;
    // Unique per attempt: concurrent joins by different members never share a name.
    let tag = hex::encode(&Sha256::digest(format!("{}:{}", i.acting_did, now).as_bytes())[..4]);
    ok(json!({"ok": true, "seat_name": format!("kp-{}-{}", pool.id, tag), "delete_agents": e.pending_delete, "replaces": e.replaces}))
}

#[derive(Deserialize)]
struct RecordIn {
    pool: String,
    acting_did: String,
    agent_did: String,
}

/// Admin: write the freshly minted agent into the `minting` enrollment (so a crash after this point
/// knows which agent to delete).
pub fn record_agent(h: &mut dyn Host, input: &[u8]) -> Result<Vec<u8>, String> {
    let i: RecordIn = parse(input, "record-agent")?;
    require_admin(h)?;
    valid_did(&i.agent_did)?;
    let mut e = load_enroll(h, &i.pool, &i.acting_did)?.ok_or("record-agent: no enrollment")?;
    if e.state != EnrollState::Minting {
        return Err("record-agent: enrollment is not minting".into());
    }
    match &e.agent_did {
        Some(a) if *a != i.agent_did => return Err("record-agent: a different agent is already recorded".into()),
        _ => {}
    }
    e.agent_did = Some(i.agent_did);
    e.minted_at = Some(h.now_secs());
    // The API mints only after every listed delete succeeded.
    e.pending_delete.clear();
    save_enroll(h, &i.pool, &i.acting_did, &e)?;
    ok(json!({"ok": true}))
}

#[derive(Deserialize)]
struct BindIn {
    pool: String,
    acting_did: String,
    agent_did: String,
    member_label: Option<String>,
    key_id: Option<String>,
}

/// Admin: minting + recorded agent → an active seat. A `replaces` seat hands its day/month
/// counters to the new seat, so a re-issue never resets or double-counts an allowance.
pub fn bind_seat(h: &mut dyn Host, input: &[u8]) -> Result<Vec<u8>, String> {
    let i: BindIn = parse(input, "bind-seat")?;
    require_admin(h)?;
    let mut pool = load_pool(h, &i.pool)?;
    let mut e = load_enroll(h, &pool.id, &i.acting_did)?.ok_or("bind-seat: no enrollment")?;
    if e.state != EnrollState::Minting || e.agent_did.as_deref() != Some(i.agent_did.as_str()) {
        return Err("bind-seat: enrollment is not minting this agent".into());
    }
    if member_closed(h, &pool.id, &i.acting_did)? {
        return Err("bind-seat: the owner revoked this member".into());
    }
    if get::<Seat>(h, MAP_SEATS, &i.agent_did)?.is_some() {
        return Err("bind-seat: agent already holds a seat".into());
    }
    for did in pool.seats.clone() {
        if let Some(s) = get::<Seat>(h, MAP_SEATS, &did)? {
            if s.member_did == i.acting_did && s.status == SeatStatus::Active {
                return Err("bind-seat: member already has an active seat in this pool".into());
            }
        }
    }
    let label = truncate_utf8(i.member_label.unwrap_or_default(), 64);
    let key_id = i.key_id.unwrap_or_default();
    if key_id.len() > 64 || !key_id.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err("bind-seat: key_id ≤ 64 alphanumerics".into());
    }
    let now = h.now_secs();
    let mut seat = Seat {
        pool: pool.id.clone(),
        agent_did: i.agent_did.clone(),
        member_did: i.acting_did.clone(),
        member_label: label,
        key_id,
        idx: pool.seats.len() as u32,
        status: SeatStatus::Active,
        created_at: now,
        day: 0,
        req_today: 0,
        tok_today: 0,
        month: String::new(),
        tok_month: 0,
        tok_total: 0,
        calls_ok: 0,
        days_active: 0,
        last_day: None,
        replaces: None,
        replaced_by: None,
    };
    let mut replaced = None;
    if let Some(old_did) = e.replaces.take() {
        let mut old = load_seat(h, &old_did)?;
        policy::roll(&mut old, now);
        seat.day = old.day;
        seat.req_today = old.req_today;
        seat.tok_today = old.tok_today;
        seat.month = old.month.clone();
        seat.tok_month = old.tok_month;
        seat.replaces = Some(old_did.clone());
        old.replaced_by = Some(i.agent_did.clone());
        replaced = Some((old_did, old));
    }
    // New seat and pool list first, the old seat's `replaced_by` last: a month sum read in between
    // counts the carried counters twice (safe), never zero times (a2a r04).
    put(h, MAP_SEATS, &i.agent_did, &seat)?;
    if e.reserved {
        pool.reserved = pool.reserved.saturating_sub(1);
        e.reserved = false;
    }
    pool.seats.push(i.agent_did.clone());
    put(h, MAP_POOLS, &pool.id.clone(), &pool)?;
    if let Some((old_did, old)) = replaced {
        put(h, MAP_SEATS, &old_did, &old)?;
    }
    e.state = EnrollState::Bound;
    e.delivered = false;
    save_enroll(h, &pool.id, &i.acting_did, &e)?;
    ok(json!({"ok": true, "idx": seat.idx, "replaces": seat.replaces}))
}

/// Admin for the member: the member has the key (copied the snippet / signed the grant).
pub fn confirm_delivery(h: &mut dyn Host, input: &[u8]) -> Result<Vec<u8>, String> {
    let i: JoinIn = parse(input, "confirm-delivery")?;
    require_admin(h)?;
    let mut e = load_enroll(h, &i.pool, &i.acting_did)?.ok_or("confirm-delivery: no enrollment")?;
    if e.state != EnrollState::Bound {
        return Err("confirm-delivery: no bound seat".into());
    }
    e.delivered = true;
    save_enroll(h, &i.pool, &i.acting_did, &e)?;
    ok(json!({"ok": true}))
}

// ---- owner actions ----------------------------------------------------------------------------

#[derive(Deserialize)]
struct SeatRef {
    pool: String,
    agent_did: String,
    acting_did: Option<String>,
}

fn owned_seat(h: &mut dyn Host, i: &SeatRef) -> Result<(Pool, Seat), String> {
    let pool = load_pool(h, &i.pool)?;
    require_owner(h, &pool, i.acting_did.as_deref())?;
    let seat = load_seat(h, &i.agent_did)?;
    if seat.pool != pool.id {
        return Err("seat is not in this pool".into());
    }
    Ok((pool, seat))
}

/// Owner: check a seat out. Runs BEFORE the API deletes the T3 agent, so the contract refuses the
/// seat even if that delete fails (a2a r03); idempotent, so the owner retries the whole revoke.
/// No invite seat is refunded; only `reissue-seat` reopens that member.
pub fn revoke_seat(h: &mut dyn Host, input: &[u8]) -> Result<Vec<u8>, String> {
    let i: SeatRef = parse(input, "revoke-seat")?;
    let (pool, mut seat) = owned_seat(h, &i)?;
    seat.status = SeatStatus::Revoked;
    put(h, MAP_SEATS, &seat.agent_did.clone(), &seat)?;
    mark(h, &seat_marker(&seat.agent_did))?;
    if let Some(mut e) = load_enroll(h, &pool.id, &seat.member_did)? {
        let latest = e.agent_did.as_deref() == Some(seat.agent_did.as_str());
        // A re-issue or lost-response re-mint of this seat is still pending: revoking the seat must
        // close it too, or the member could finish the join and get a new key after the revoke.
        let pending = e.replaces.as_deref() == Some(seat.agent_did.as_str()) && e.state != EnrollState::Bound;
        if latest || pending {
            // A minted-but-unbound replacement agent is listed for deletion; the revoked seat stays
            // recorded so the owner can still re-issue it (spec: re-issue works on a revoked seat).
            if e.agent_did.as_deref().is_some_and(|a| a != seat.agent_did) {
                e.pending_delete.push(e.agent_did.take().unwrap_or_default());
                e.agent_did = Some(seat.agent_did.clone());
            }
            if e.reserved {
                let mut p = load_pool(h, &pool.id)?;
                p.reserved = p.reserved.saturating_sub(1);
                put(h, MAP_POOLS, &p.id.clone(), &p)?;
                e.reserved = false;
            }
            e.state = EnrollState::Revoked;
            save_enroll(h, &pool.id, &seat.member_did, &e)?;
            mark(h, &member_marker(&pool.id, &seat.member_did))?;
        }
    }
    ok(json!({"ok": true, "idx": seat.idx, "status": "revoked", "delete_agents": load_enroll(h, &pool.id, &seat.member_did)?.map(|e| e.pending_delete).unwrap_or_default()}))
}

/// Owner: revoke the member's latest seat and reopen their enrollment so they can sign in again
/// and get a new key, inheriting the old seat's counters.
pub fn reissue_seat(h: &mut dyn Host, input: &[u8]) -> Result<Vec<u8>, String> {
    let i: SeatRef = parse(input, "reissue-seat")?;
    let (pool, mut seat) = owned_seat(h, &i)?;
    let mut e = load_enroll(h, &pool.id, &seat.member_did)?.ok_or("reissue-seat: no enrollment")?;
    if e.state == EnrollState::Claimed && e.replaces.as_deref() == Some(seat.agent_did.as_str()) {
        return ok(json!({"ok": true, "idx": seat.idx, "status": "reopened"}));
    }
    let latest = e.agent_did.as_deref() == Some(seat.agent_did.as_str()) || e.replaces.as_deref() == Some(seat.agent_did.as_str());
    if !latest {
        return Err("reissue-seat: not the member's latest seat".into());
    }
    // Check room and reserve the replacement's global seat BEFORE anything is revoked or deleted,
    // so a re-issue is never stranded and concurrent re-issues cannot overshoot the budget.
    let minted: u32 = get(h, MAP_INDEX, "seats_minted")?.unwrap_or(0);
    if minted >= config(h)?.max_seats || pool.seats.len() >= MAX_POOL_HISTORY {
        return ok(json!({"ok": false, "status": 503, "code": "keypool_capacity", "message": "no room to re-issue a seat (seat budget or pool history full)"}));
    }
    put(h, MAP_INDEX, "seats_minted", &(minted + 1))?;
    // The old agent stays listed until the member's next join has deleted it (record-agent clears
    // the list), so a failed delete in the owner's request is retried, not orphaned.
    if !e.pending_delete.contains(&seat.agent_did) {
        e.pending_delete.push(seat.agent_did.clone());
    }
    if let Some(a) = e.agent_did.clone().filter(|a| *a != seat.agent_did) {
        e.pending_delete.push(a); // an unbound re-mint in flight
    }
    if e.reserved {
        let mut p = load_pool(h, &pool.id)?;
        p.reserved = p.reserved.saturating_sub(1);
        put(h, MAP_POOLS, &p.id.clone(), &p)?;
        e.reserved = false;
    }
    seat.status = SeatStatus::Revoked;
    put(h, MAP_SEATS, &seat.agent_did.clone(), &seat)?;
    mark(h, &seat_marker(&seat.agent_did))?;
    // Re-issue is the one action that reopens a revoked member.
    let map = h.map(MAP_REVOKED);
    h.kv_delete(&map, member_marker(&pool.id, &seat.member_did).as_bytes())?;
    e.state = EnrollState::Claimed;
    e.agent_did = None;
    e.started_at = None;
    e.minted_at = None;
    e.delivered = false;
    e.remints = 0;
    e.replaces = Some(seat.agent_did.clone());
    save_enroll(h, &pool.id, &seat.member_did, &e)?;
    ok(json!({"ok": true, "idx": seat.idx, "status": "reopened", "delete_agents": e.pending_delete}))
}

#[derive(Deserialize)]
struct PoolAct {
    pool: String,
    acting_did: Option<String>,
}

fn set_killed(h: &mut dyn Host, input: &[u8], f: &str, killed: bool) -> Result<Vec<u8>, String> {
    let i: PoolAct = parse(input, f)?;
    let mut pool = load_pool(h, &i.pool)?;
    require_owner(h, &pool, i.acting_did.as_deref())?;
    pool.killed = killed;
    put(h, MAP_POOLS, &pool.id.clone(), &pool)?;
    ok(json!({"ok": true, "killed": killed}))
}

/// Owner kill switch: every seat refuses at once (reversible).
pub fn kill_pool(h: &mut dyn Host, input: &[u8]) -> Result<Vec<u8>, String> {
    set_killed(h, input, "kill-pool", true)
}

pub fn unkill_pool(h: &mut dyn Host, input: &[u8]) -> Result<Vec<u8>, String> {
    set_killed(h, input, "unkill-pool", false)
}

#[derive(Deserialize)]
struct CapsIn {
    pool: String,
    acting_did: Option<String>,
    cap_req_day: Option<u64>,
    cap_tok_day: Option<u64>,
    cap_tok_month: Option<u64>,
    max_tokens: Option<u64>,
    models: Option<Vec<String>>,
}

/// Owner: edit allowances / model list (the top-up path raises caps here).
pub fn set_caps(h: &mut dyn Host, input: &[u8]) -> Result<Vec<u8>, String> {
    let i: CapsIn = parse(input, "set-caps")?;
    let mut pool = load_pool(h, &i.pool)?;
    require_owner(h, &pool, i.acting_did.as_deref())?;
    for c in [i.cap_req_day, i.cap_tok_day, i.cap_tok_month].into_iter().flatten() {
        if c == 0 || c > policy::MAX_CAP {
            return Err("set-caps: caps must be 1..=10^12".into());
        }
    }
    if let Some(m) = i.max_tokens {
        if m == 0 || m > policy::MAX_TOKENS_LIMIT {
            return Err("set-caps: max_tokens 1..=1,000,000".into());
        }
        pool.max_tokens = m;
    }
    if let Some(ms) = i.models {
        if ms.is_empty() || ms.len() > 16 || ms.iter().any(|m| m.is_empty() || m.len() > 64) {
            return Err("set-caps: 1-16 models, each 1-64 bytes".into());
        }
        pool.models = ms;
    }
    pool.cap_req_day = i.cap_req_day.unwrap_or(pool.cap_req_day);
    pool.cap_tok_day = i.cap_tok_day.unwrap_or(pool.cap_tok_day);
    pool.cap_tok_month = i.cap_tok_month.unwrap_or(pool.cap_tok_month);
    put(h, MAP_POOLS, &pool.id.clone(), &pool)?;
    ok(json!({"ok": true, "cap_req_day": pool.cap_req_day, "cap_tok_day": pool.cap_tok_day,
              "cap_tok_month": pool.cap_tok_month, "max_tokens": pool.max_tokens, "models": pool.models}))
}

// ---- views ------------------------------------------------------------------------------------

#[derive(Deserialize)]
struct SeatStatusIn {
    pool: String,
    /// Absent when the seat agent itself (or its member) calls; the admin passes the member or owner.
    acting_did: Option<String>,
}

/// The seat agent itself, its member, or the admin acting for the member (the owner reads every
/// seat through `pool-status`). Used by
/// `GET /v1/models` and the member's page. No key, no emails.
pub fn seat_status(h: &mut dyn Host, input: &[u8]) -> Result<Vec<u8>, String> {
    let i: SeatStatusIn = parse(input, "seat-status")?;
    let pool = load_pool(h, &i.pool)?;
    let c = caller(h)?;
    let admin = config(h)?.admin_did;
    let who = if c == admin { i.acting_did.clone().ok_or("seat-status: acting_did required")? } else { c };
    let agent = match get::<Seat>(h, MAP_SEATS, &who)? {
        Some(s) if s.pool == pool.id => Some(who.clone()),
        _ => load_enroll(h, &pool.id, &who)?.and_then(|e| e.agent_did),
    };
    let enrollment = load_enroll(h, &pool.id, &who)?;
    let seat = match &agent {
        Some(a) => get::<Seat>(h, MAP_SEATS, a)?.map(|mut s| {
            if seat_revoked(h, a).unwrap_or(false) {
                s.status = SeatStatus::Revoked;
            }
            s
        }),
        None => None,
    };
    if seat.is_none() && enrollment.is_none() {
        return Err("forbidden: no seat in this pool".into());
    }
    let now = h.now_secs();
    let seat_v = seat.map(|mut s| {
        policy::roll(&mut s, now);
        json!({"idx": s.idx, "agent_did": s.agent_did, "status": s.status, "req_today": s.req_today,
               "tok_today": s.tok_today, "tok_month": s.tok_month, "calls_ok": s.calls_ok,
               "reset_ms": policy::ms_to_next_day(now)})
    });
    ok(json!({
        "ok": true,
        "pool": {"id": pool.id, "name": pool.name, "upstream_host": pool.upstream_host, "models": pool.models,
                 "max_tokens": pool.max_tokens, "cap_req_day": pool.cap_req_day, "cap_tok_day": pool.cap_tok_day,
                 "killed": pool.killed, "upstream_state": pool.upstream_state},
        "enrollment": enrollment.map(|e| json!({"state": e.state, "delivered": e.delivered, "remints": e.remints})),
        "seat": seat_v,
        "version": crate::handlers::CONTRACT_VERSION,
    }))
}

#[derive(Deserialize, Default)]
struct ExportIn {
    pool: Option<String>,
}

/// Admin: every seat's counters for the traction count. No emails, no labels, no key.
pub fn seat_export(h: &mut dyn Host, input: &[u8]) -> Result<Vec<u8>, String> {
    let i: ExportIn = if input.is_empty() { ExportIn::default() } else { parse(input, "seat-export")? };
    require_admin(h)?;
    let pools: Vec<String> = match i.pool {
        Some(p) => alloc::vec![p],
        None => get(h, MAP_INDEX, "pools")?.unwrap_or_default(),
    };
    let mut rows = Vec::new();
    for pid in pools {
        let pool = load_pool(h, &pid)?;
        for did in &pool.seats {
            if let Some(s) = get::<Seat>(h, MAP_SEATS, did)? {
                rows.push(json!({"pool": s.pool, "idx": s.idx, "agent_did": s.agent_did, "member_did": s.member_did,
                    "status": s.status, "created_at": s.created_at, "replaces": s.replaces, "replaced_by": s.replaced_by,
                    "calls_ok": s.calls_ok, "days_active": s.days_active, "last_day": s.last_day, "tok_total": s.tok_total}));
            }
        }
    }
    ok(json!({"ok": true, "seats": rows, "version": crate::handlers::CONTRACT_VERSION}))
}

/// Cut a string to at most `max` bytes on a char boundary.
pub fn truncate_utf8(mut s: String, max: usize) -> String {
    if s.len() > max {
        let mut end = max;
        while !s.is_char_boundary(end) {
            end -= 1;
        }
        s.truncate(end);
    }
    s
}

#[derive(Deserialize)]
struct TopupIn {
    pool: String,
    acting_did: Option<String>,
    agent_did: String,
    amount: u64,
}

/// Owner (via the admin relay): record a top-up BEFORE the API funds the agent, so the org's
/// credits spent on one pool stay under `Config.max_pool_topup`. Active seats of this pool only.
pub fn note_topup(h: &mut dyn Host, input: &[u8]) -> Result<Vec<u8>, String> {
    let i: TopupIn = parse(input, "note-topup")?;
    let mut pool = load_pool(h, &i.pool)?;
    require_owner(h, &pool, i.acting_did.as_deref())?;
    let seat = load_seat(h, &i.agent_did)?;
    if seat.pool != pool.id || seat.status != SeatStatus::Active || seat_revoked(h, &seat.agent_did)? {
        return Err("note-topup: not an active seat of this pool".into());
    }
    let cap = config(h)?.max_pool_topup;
    if i.amount == 0 || pool.topped_up.saturating_add(i.amount) > cap {
        return ok(json!({"ok": false, "status": 409, "code": "keypool_topup_limit", "message": format!("this pool's top-ups would exceed {cap} credits"), "topped_up": pool.topped_up}));
    }
    let total: u64 = get(h, MAP_INDEX, "topped_up_total")?.unwrap_or(0);
    let global = config(h)?.max_total_topup;
    if total.saturating_add(i.amount) > global {
        return ok(json!({"ok": false, "status": 503, "code": "keypool_topup_budget", "message": "Keypool's testnet top-up budget is used up; ask the Keypool team"}));
    }
    put(h, MAP_INDEX, "topped_up_total", &(total + i.amount))?;
    pool.topped_up += i.amount;
    put(h, MAP_POOLS, &pool.id.clone(), &pool)?;
    ok(json!({"ok": true, "topped_up": pool.topped_up, "cap": cap}))
}
