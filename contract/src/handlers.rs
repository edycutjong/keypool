//! Contract functions, written against [`Host`]. Each takes the JSON `input` bytes and returns
//! JSON bytes. Policy refusals are `Ok({"ok": false, ...})`; `Err` is reserved for internal faults
//! and caller/auth errors that never reach the activity log as a policy outcome.

use alloc::format;
use alloc::string::{String, ToString};
use alloc::vec::Vec;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::host::{Egress, Host};
use crate::model::*;
use crate::policy::{self, Deny};

pub const CONTRACT_VERSION: &str = env!("CARGO_PKG_VERSION");

pub(crate) fn parse<T: DeserializeOwned>(input: &[u8], f: &str) -> Result<T, String> {
    serde_json::from_slice(input).map_err(|e| format!("{f}: bad input: {e}"))
}

/// Same, but never echoes serde's message (it can quote the offending value, e.g. a key).
pub(crate) fn parse_quiet<T: DeserializeOwned>(input: &[u8], f: &str) -> Result<T, String> {
    serde_json::from_slice(input).map_err(|_| format!("{f}: bad input"))
}

pub(crate) fn get<T: DeserializeOwned>(h: &mut dyn Host, tail: &str, key: &str) -> Result<Option<T>, String> {
    let map = h.map(tail);
    match h.kv_get(&map, key.as_bytes())? {
        None => Ok(None),
        Some(b) => serde_json::from_slice(&b).map(Some).map_err(|e| format!("{tail}/{key}: corrupt: {e}")),
    }
}

pub(crate) fn put<T: Serialize>(h: &mut dyn Host, tail: &str, key: &str, v: &T) -> Result<(), String> {
    let map = h.map(tail);
    let b = serde_json::to_vec(v).map_err(|e| e.to_string())?;
    h.kv_put(&map, key.as_bytes(), &b)
}

pub(crate) fn caller(h: &dyn Host) -> Result<String, String> {
    h.caller().ok_or_else(|| "unauthenticated: no calling DID".to_string())
}

pub(crate) fn config(h: &mut dyn Host) -> Result<Config, String> {
    get(h, MAP_CONFIG, "main")?.ok_or_else(|| "not initialised".to_string())
}

pub(crate) fn load_pool(h: &mut dyn Host, id: &str) -> Result<Pool, String> {
    get(h, MAP_POOLS, id)?.ok_or_else(|| format!("unknown pool {id}"))
}

/// The owner acts directly, or the admin acts for the owner (`acting_did` = owner), e.g. when the
/// API calls on the owner's behalf from a verified session ticket.
pub(crate) fn require_owner(h: &mut dyn Host, pool: &Pool, acting_did: Option<&str>) -> Result<(), String> {
    let c = caller(h)?;
    if c == pool.owner_did {
        return Ok(());
    }
    let cfg = config(h)?;
    if c == cfg.admin_did && acting_did == Some(pool.owner_did.as_str()) {
        return Ok(());
    }
    Err("forbidden: caller is not the pool owner".into())
}

pub(crate) fn deny_json(d: &Deny, pool: &str, seat: Option<&Seat>) -> Vec<u8> {
    let seat_label = seat.map(|s| s.idx.to_string()).unwrap_or_default();
    let v = json!({
        "ok": false,
        "status": d.status,
        "code": d.code,
        "message": d.message,
        "reset_ms": d.reset_ms,
        "custom": {"pool": pool, "seat": seat_label, "deny": d.deny},
    });
    serde_json::to_vec(&v).unwrap_or_default()
}

// ---- init -------------------------------------------------------------------------------------

#[derive(Deserialize)]
struct InitIn {
    org_did: String,
    max_seats: Option<u32>,
    max_pool_topup: Option<u64>,
    max_total_topup: Option<u64>,
}

/// One-time setup, callable only by the tenant that owns the contract (so no other DID can front-run
/// the registration and make themselves admin): records the admin and org DIDs.
pub fn init(h: &mut dyn Host, input: &[u8]) -> Result<Vec<u8>, String> {
    let i: InitIn = parse(input, "init")?;
    let c = caller(h)?;
    if c != h.tenant_did() {
        return Err("forbidden: only the tenant can initialise the contract".into());
    }
    if get::<Config>(h, MAP_CONFIG, "main")?.is_some() {
        return Err("init: already initialised".into());
    }
    let cfg = Config {
        admin_did: c,
        org_did: i.org_did,
        version: CONTRACT_VERSION.into(),
        max_seats: i.max_seats.unwrap_or_else(default_max_seats),
        max_pool_topup: i.max_pool_topup.unwrap_or_else(default_max_pool_topup),
        max_total_topup: i.max_total_topup.unwrap_or_else(default_max_total_topup),
    };
    put(h, MAP_CONFIG, "main", &cfg)?;
    Ok(serde_json::to_vec(&json!({"ok": true, "admin_did": cfg.admin_did, "version": cfg.version})).unwrap_or_default())
}

// ---- create-pool ------------------------------------------------------------------------------

#[derive(Deserialize)]
struct CreatePoolIn {
    name: String,
    upstream_host: String,
    base_path: String,
    models: Vec<String>,
    max_tokens: u64,
    cap_tok_month: Option<u64>,
    cap_req_day: u64,
    cap_tok_day: u64,
}

const DEFAULT_CAP_TOK_MONTH: u64 = 2_000_000;
/// Every seat is funded from Keypool's one org, so pools per owner are bounded (with seats per pool,
/// a global seat budget and a per-pool top-up ledger in `enroll.rs`).
pub const MAX_POOLS_PER_OWNER: usize = 3;

/// Any signed-in DID creates a pool it owns.
pub fn create_pool(h: &mut dyn Host, input: &[u8]) -> Result<Vec<u8>, String> {
    let i: CreatePoolIn = parse(input, "create-pool")?;
    let owner = caller(h)?;
    let name = i.name.trim();
    if name.is_empty() || name.len() > 64 {
        return Err("create-pool: name must be 1-64 bytes".into());
    }
    policy::validate_host(&i.upstream_host).map_err(|e| format!("create-pool: {e}"))?;
    policy::validate_base_path(&i.base_path).map_err(|e| format!("create-pool: {e}"))?;
    if i.models.is_empty() || i.models.len() > 16 || i.models.iter().any(|m| m.is_empty() || m.len() > 64) {
        return Err("create-pool: 1-16 models, each 1-64 bytes".into());
    }
    if i.max_tokens == 0 || i.cap_req_day == 0 || i.cap_tok_day == 0 {
        return Err("create-pool: max_tokens and daily caps must be > 0".into());
    }
    let caps = [i.cap_req_day, i.cap_tok_day, i.cap_tok_month.unwrap_or(DEFAULT_CAP_TOK_MONTH)];
    if i.max_tokens > policy::MAX_TOKENS_LIMIT || caps.iter().any(|c| *c > policy::MAX_CAP) {
        return Err("create-pool: max_tokens ≤ 1,000,000 and caps ≤ 10^12".into());
    }
    let now = h.now_secs();
    let id = {
        use sha2::{Digest, Sha256};
        let mut d = Sha256::new();
        d.update(owner.as_bytes());
        d.update(name.as_bytes());
        d.update(now.to_be_bytes());
        hex::encode(&d.finalize()[..8])
    };
    if get::<Pool>(h, MAP_POOLS, &id)?.is_some() {
        return Err("create-pool: retry (id collision)".into());
    }
    // Checked before any write, so a refused call leaves no pool behind even without a rollback.
    let owner_key = format!("owner:{owner}");
    let mut mine: Vec<String> = get(h, MAP_INDEX, &owner_key)?.unwrap_or_default();
    if mine.len() >= MAX_POOLS_PER_OWNER {
        return Err(format!("create-pool: at most {MAX_POOLS_PER_OWNER} pools per owner"));
    }
    let pool = Pool {
        id: id.clone(),
        owner_did: owner,
        name: name.into(),
        upstream_host: i.upstream_host,
        base_path: i.base_path,
        models: i.models,
        max_tokens: i.max_tokens,
        cap_tok_month: i.cap_tok_month.unwrap_or(DEFAULT_CAP_TOK_MONTH),
        cap_req_day: i.cap_req_day,
        cap_tok_day: i.cap_tok_day,
        killed: false,
        fp: None,
        sealed_at: None,
        upstream_state: UpstreamState::Unsealed,
        seats: Vec::new(),
        created_at: now,
        topped_up: 0,
        reserved: 0,
    };
    put(h, MAP_POOLS, &id, &pool)?;
    mine.push(id.clone());
    put(h, MAP_INDEX, &owner_key, &mine)?;
    let mut index: Vec<String> = get(h, MAP_INDEX, "pools")?.unwrap_or_default();
    index.push(id.clone());
    put(h, MAP_INDEX, "pools", &index)?;
    Ok(serde_json::to_vec(&json!({"ok": true, "pool": id})).unwrap_or_default())
}

// ---- seal-key ---------------------------------------------------------------------------------

#[derive(Deserialize)]
struct SealIn {
    pool: String,
    key: String,
}

/// Owner only (never the admin on the owner's behalf: the key travels only in the owner's own
/// encrypted session). Stores the key in `kp-keys`; returns the fingerprint, never the key.
pub fn seal_key(h: &mut dyn Host, input: &[u8]) -> Result<Vec<u8>, String> {
    let i: SealIn = parse_quiet(input, "seal-key")?;
    let mut pool = load_pool(h, &i.pool)?;
    if caller(h)? != pool.owner_did {
        return Err("forbidden: only the pool owner can seal its key".into());
    }
    let key = i.key.trim();
    policy::validate_key(key).map_err(|e| format!("seal-key: {e}"))?;
    let map = h.map(MAP_KEYS);
    h.kv_put(&map, pool.id.as_bytes(), key.as_bytes())?;
    let fp = policy::fingerprint(key.as_bytes());
    let now = h.now_secs();
    pool.fp = Some(fp.clone());
    pool.sealed_at = Some(now);
    pool.upstream_state = UpstreamState::Sealed;
    put(h, MAP_POOLS, &pool.id.clone(), &pool)?;
    Ok(serde_json::to_vec(&json!({"ok": true, "fp": fp, "sealed_at": now})).unwrap_or_default())
}

/// Recompute the key fingerprint from `kp-keys`; on mismatch mark the pool and persist.
fn verify_fp(h: &mut dyn Host, pool: &mut Pool) -> Result<bool, String> {
    let Some(stored) = pool.fp.clone() else { return Ok(true) };
    let map = h.map(MAP_KEYS);
    let ok = match h.kv_get(&map, pool.id.as_bytes())? {
        Some(k) => policy::fingerprint(&k) == stored,
        None => false,
    };
    if !ok && pool.upstream_state != UpstreamState::FpMismatch {
        pool.upstream_state = UpstreamState::FpMismatch;
        put(h, MAP_POOLS, &pool.id.clone(), pool)?;
    }
    Ok(ok)
}

// ---- pool-status ------------------------------------------------------------------------------

#[derive(Deserialize)]
struct PoolRef {
    pool: String,
    acting_did: Option<String>,
}

#[derive(Serialize)]
struct SeatView<'a> {
    idx: u32,
    agent_did: &'a str,
    status: &'a SeatStatus,
    req_today: u64,
    tok_today: u64,
    tok_month: u64,
    calls_ok: u64,
    days_active: u64,
}

/// Owner (or admin acting for the owner): pool config, recomputed fingerprint check, per-seat
/// counters. Never the key, never emails.
pub fn pool_status(h: &mut dyn Host, input: &[u8]) -> Result<Vec<u8>, String> {
    let i: PoolRef = parse(input, "pool-status")?;
    let mut pool = load_pool(h, &i.pool)?;
    require_owner(h, &pool, i.acting_did.as_deref())?;
    let fp_ok = verify_fp(h, &mut pool)?;
    let now = h.now_secs();
    let month = policy::month_of(now);
    let mut seats = Vec::new();
    let mut month_total = 0u64;
    for did in pool.seats.clone() {
        if let Some(mut s) = get::<Seat>(h, MAP_SEATS, &did)? {
            policy::roll(&mut s, now);
            if crate::enroll::seat_revoked(h, &did)? {
                s.status = SeatStatus::Revoked;
            }
            month_total = month_total.saturating_add(policy::month_contribution(&s, &month));
            seats.push(s);
        }
    }
    let views: Vec<SeatView> = seats
        .iter()
        .map(|s| SeatView {
            idx: s.idx,
            agent_did: &s.agent_did,
            status: &s.status,
            req_today: s.req_today,
            tok_today: s.tok_today,
            tok_month: s.tok_month,
            calls_ok: s.calls_ok,
            days_active: s.days_active,
        })
        .collect();
    let v = json!({
        "ok": true,
        "pool": {
            "id": pool.id, "name": pool.name, "upstream_host": pool.upstream_host, "base_path": pool.base_path,
            "models": pool.models, "max_tokens": pool.max_tokens, "cap_tok_month": pool.cap_tok_month,
            "cap_req_day": pool.cap_req_day, "cap_tok_day": pool.cap_tok_day, "killed": pool.killed,
            "fp": pool.fp, "fp_ok": fp_ok, "sealed_at": pool.sealed_at, "upstream_state": pool.upstream_state,
            "month": month, "tok_month_total": month_total,
        },
        "seats": views,
        "version": CONTRACT_VERSION,
    });
    Ok(serde_json::to_vec(&v).unwrap_or_default())
}

// ---- chat -------------------------------------------------------------------------------------

#[derive(Deserialize)]
struct ChatIn {
    pool: String,
    /// The OpenAI chat-completions request body, as a JSON value.
    body: Value,
}

/// A seat agent calls for its member: checks → read sealed key → `http` POST → settle.
pub fn chat(h: &mut dyn Host, input: &[u8]) -> Result<Vec<u8>, String> {
    if input.len() > policy::MAX_BODY_BYTES + 1024 {
        return Err("chat: request too large (256 KiB body limit)".into());
    }
    let i: ChatIn = parse_quiet(input, "chat")?;
    let who = caller(h)?;
    let mut pool = load_pool(h, &i.pool)?;
    // The host stamps either the seat agent (self `invoke`) or the member named by `pii_did`: an
    // open testnet question, so accept both. A member resolves to their bound seat.
    let agent = match get::<Seat>(h, MAP_SEATS, &who)? {
        Some(_) => who.clone(),
        None => match get::<Enrollment>(h, MAP_ENROLL, &crate::enroll::enroll_key(&pool.id, &who))? {
            Some(Enrollment { state: EnrollState::Bound, agent_did: Some(a), .. }) => a,
            _ => who.clone(),
        },
    };
    let Some(mut seat) = get::<Seat>(h, MAP_SEATS, &agent)? else {
        let d = Deny { status: 403, code: "keypool_no_seat", message: "caller holds no seat".into(), deny: "seat", reset_ms: None };
        // `seen_caller` tells the spike which DID the host stamps on a delegated `invoke`
        // (the seat agent, or the member named by `pii_did`): an open testnet question.
        let mut v: Value = serde_json::from_slice(&deny_json(&d, &pool.id, None)).unwrap_or_default();
        v["seen_caller"] = Value::String(short_did(&who));
        return Ok(serde_json::to_vec(&v).unwrap_or_default());
    };
    let now = h.now_secs();
    policy::roll(&mut seat, now);

    let fp_ok = verify_fp(h, &mut pool)?;
    // The marker, not only the seat document: `chat` itself rewrites that document on admit.
    if crate::enroll::seat_revoked(h, &agent)? {
        seat.status = SeatStatus::Revoked;
    }
    if let Err(d) = policy::check_state(&pool, &seat, fp_ok) {
        return Ok(deny_json(&d, &pool.id, Some(&seat)));
    }
    let raw = serde_json::to_vec(&i.body).map_err(|e| e.to_string())?;
    let n = match policy::normalise(&raw, &pool) {
        Ok(n) => n,
        Err(d) => return Ok(deny_json(&d, &pool.id, Some(&seat))),
    };
    let month = policy::month_of(now);
    let mut pool_month = policy::month_contribution(&seat, &month);
    for did in pool.seats.iter().filter(|d| **d != seat.agent_did) {
        if let Some(mut s) = get::<Seat>(h, MAP_SEATS, did)? {
            policy::roll(&mut s, now);
            pool_month = pool_month.saturating_add(policy::month_contribution(&s, &month));
        }
    }
    if let Err(d) = policy::check_allowance(&pool, &seat, n.reserve, pool_month, now) {
        return Ok(deny_json(&d, &pool.id, Some(&seat)));
    }
    // Charge the request and its full reserve before egress (trued up after).
    policy::admit(&mut seat, n.reserve, now);
    put(h, MAP_SEATS, &agent, &seat)?;

    let key = {
        let map = h.map(MAP_KEYS);
        let k = h.kv_get(&map, pool.id.as_bytes())?.ok_or("sealed key missing")?;
        String::from_utf8(k).map_err(|_| "sealed key not UTF-8".to_string())?
    };
    let url = format!("https://{}{}/chat/completions", pool.upstream_host, pool.base_path);
    let headers = alloc::vec![
        ("Authorization".to_string(), format!("Bearer {key}")),
        ("Content-Type".to_string(), "application/json".to_string()),
    ];
    let egress = h.http_post(&url, headers, n.body);

    // The raw provider body is used only for the usage figure; what the member gets is
    // `sanitize_upstream`'s decoded-then-scrubbed value. A host error string is never logged
    // (it can quote the request).
    let (code, body, upstream) = match egress {
        Egress::Response { code, body } => {
            let v = sanitize_upstream(code, &body, &key);
            (Some(code), body, Some(v))
        }
        Egress::Failed(_) => {
            h.log("chat egress failed: no provider response within the egress limit");
            (None, Vec::new(), None)
        }
    };
    drop(key);
    let (tokens, success) = policy::charge(code, &body, n.reserve);
    drop(body);
    // Re-read the seat after egress: another call from the same seat may have settled while this
    // one waited on the upstream, and writing back the pre-egress copy would erase its charge.
    // (Whether T3 makes this read-modify-write atomic is a testnet question; caps are stated as
    // soft under concurrency.)
    let mut seat = get::<Seat>(h, MAP_SEATS, &agent)?.ok_or("seat vanished during the call")?;
    let after = h.now_secs().max(now);
    match live_replacement(h, &seat)? {
        // A re-issue or re-mint during the call copied this seat's day/month counters, reserve
        // included, to the replacement: settle the allowance there, the lifetime totals here.
        Some((live_did, mut live)) => {
            policy::true_up_periods(&mut live, n.reserve, tokens, now, after);
            put(h, MAP_SEATS, &live_did, &live)?;
            policy::true_up_totals(&mut seat, n.reserve, tokens, success, after);
        }
        None => policy::true_up(&mut seat, n.reserve, tokens, success, now, after),
    }
    put(h, MAP_SEATS, &agent, &seat)?;
    // Only 401 means the key itself is dead. A 403 can be a model the key lacks, a region block or
    // arrears: refusing that one call is enough, and any member could otherwise halt the pool.
    if code == Some(401) {
        // Re-read: the owner may have paused the pool or re-sealed a new key during the call. Only
        // mark the key rejected if it is still the key this call used.
        let mut fresh = load_pool(h, &pool.id)?;
        if fresh.fp == pool.fp && fresh.upstream_state == UpstreamState::Sealed {
            fresh.upstream_state = UpstreamState::Rejected;
            put(h, MAP_POOLS, &fresh.id.clone(), &fresh)?;
        }
    }

    let custom = json!({"pool": pool.id, "seat": seat.idx.to_string(), "tok": tokens.to_string()});
    let v = match (code, upstream) {
        (Some(c), Some(upstream)) => json!({"ok": (200..300).contains(&c), "upstream_status": c, "body": upstream, "custom": custom}),
        _ => json!({"ok": false, "status": 504, "code": "keypool_upstream_unreachable",
                    "message": "the provider could not be reached within the egress limit", "custom": custom}),
    };
    Ok(serde_json::to_vec(&v).unwrap_or_default())
}

/// The seat that now holds `seat`'s allowance counters, if a re-issue or re-mint replaced it.
/// Followed to the end of the chain (a2a r04: a fixed 4-hop limit was shorter than the chains the
/// state machine allows). Bounded at twice the pool's seat-history limit: re-issue checks that limit
/// when it is issued, so re-issues pending at the same time can overshoot it slightly.
fn live_replacement(h: &mut dyn Host, seat: &Seat) -> Result<Option<(String, Seat)>, String> {
    let mut next = seat.replaced_by.clone();
    let mut found = None;
    for _ in 0..crate::enroll::MAX_POOL_HISTORY * 2 {
        let Some(did) = next.take() else { break };
        let Some(s) = get::<Seat>(h, MAP_SEATS, &did)? else { break };
        next = s.replaced_by.clone();
        found = Some((did, s));
    }
    Ok(found)
}

/// What a member gets back from the provider.
/// - 2xx: the body is DECODED first and every string (and object key) is scrubbed after decoding,
///   so an echo of the key in any JSON escape form (a backslash-u escape of any character) cannot survive
///   (a2a r03: scrubbing bytes and then decoding can rebuild the key). Nothing is truncated.
/// - Non-2xx: no provider-written text at all (a2a r04: a truncated or partial echo of the key
///   cannot be scrubbed by exact match). A fixed message, plus `error.type` / `error.code` only when
///   they are short identifiers that share no 8-byte fragment with the key.
/// - A non-JSON 2xx body becomes a scrubbed string of at most 2048 characters (scrubbed before the cut).
fn sanitize_upstream(code: u16, body: &[u8], key: &str) -> Value {
    if !(200..300).contains(&code) {
        return error_summary(code, serde_json::from_slice::<Value>(body).ok().as_ref(), key);
    }
    match serde_json::from_slice::<Value>(body) {
        Ok(mut v) => {
            scrub_value(&mut v, key);
            v
        }
        Err(_) => {
            let s = String::from_utf8_lossy(&scrub(body.to_vec(), key.as_bytes())).into_owned();
            let s = s.replace(key, "[sealed]");
            Value::String(s.chars().take(2048).collect())
        }
    }
}

fn error_summary(code: u16, v: Option<&Value>, key: &str) -> Value {
    let e = v.and_then(|v| v.get("error").filter(|e| e.is_object()).or(Some(v)));
    let mut out = serde_json::Map::new();
    out.insert("message".into(), Value::String(format!("The provider refused the request (HTTP {code}).")));
    for k in ["type", "code"] {
        match e.and_then(|e| e.get(k)) {
            Some(Value::String(s)) if is_safe_identifier(s, key) => {
                out.insert(k.into(), Value::String(s.clone()));
            }
            Some(n @ Value::Number(_)) => {
                out.insert(k.into(), n.clone());
            }
            _ => {}
        }
    }
    json!({ "error": Value::Object(out) })
}

/// A provider error identifier such as `invalid_api_key` or `context_length_exceeded`: ≤ 64 bytes
/// of `[A-Za-z0-9_.-]`, and no 8-byte window of the key inside it.
fn is_safe_identifier(s: &str, key: &str) -> bool {
    let shape = !s.is_empty() && s.len() <= 64 && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'));
    shape && !(key.len() >= 8 && key.as_bytes().windows(8).any(|w| s.as_bytes().windows(8).any(|x| x == w)))
}

/// Replace the key in every decoded string and object key of a JSON value.
fn scrub_value(v: &mut Value, key: &str) {
    match v {
        Value::String(s) if !key.is_empty() && s.contains(key) => *s = s.replace(key, "[sealed]"),
        Value::Array(a) => a.iter_mut().for_each(|x| scrub_value(x, key)),
        Value::Object(m) => {
            let old = core::mem::take(m);
            for (k, mut x) in old {
                scrub_value(&mut x, key);
                let k = if !key.is_empty() && k.contains(key) { k.replace(key, "[sealed]") } else { k };
                m.insert(k, x);
            }
        }
        _ => {}
    }
}

/// Replace every occurrence of the sealed key in raw bytes (the non-JSON fallback).
fn scrub(body: Vec<u8>, key: &[u8]) -> Vec<u8> {
    if key.is_empty() || body.len() < key.len() {
        return body;
    }
    let mut out = Vec::with_capacity(body.len());
    let mut i = 0;
    while i < body.len() {
        if body[i..].starts_with(key) {
            out.extend_from_slice(b"[sealed]");
            i += key.len();
        } else {
            out.push(body[i]);
            i += 1;
        }
    }
    out
}

pub(crate) fn short_did(did: &str) -> String {
    match did.strip_prefix("did:t3n:") {
        Some(h) if h.len() > 8 => format!("did:t3n:{}…{}", &h[..4], &h[h.len() - 2..]),
        _ => did.chars().take(24).collect(),
    }
}
