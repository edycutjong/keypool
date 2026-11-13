//! State-machine tests against an in-memory host.

use alloc::collections::BTreeMap;
use alloc::string::{String, ToString};
use alloc::vec;
use alloc::vec::Vec;
use serde_json::{json, Value};

use crate::handlers;
use crate::host::{Egress, Host};
use crate::model::*;

const ADMIN: &str = "did:t3n:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OWNER: &str = "did:t3n:0000000000000000000000000000000000000001";
const MEMBER: &str = "did:t3n:0000000000000000000000000000000000000002";
const AGENT: &str = "did:t3n:00000000000000000000000000000000000000a1";
const AGENT2: &str = "did:t3n:00000000000000000000000000000000000000a2";
const KEY: &str = "sk-test-0123456789abcdef";
const NOW: u64 = 1_794_528_000 + 3600; // 2026-11-13T01:00:00Z

struct Fake {
    kv: BTreeMap<(String, Vec<u8>), Vec<u8>>,
    caller: Option<String>,
    now: u64,
    reply: Egress,
    sent: Vec<(String, Vec<(String, String)>, Vec<u8>)>,
    /// Runs while this call waits on the upstream (simulates a parallel writer).
    during_egress: Option<fn(&mut Fake)>,
    /// AGENT's `req_today` as stored at the moment of egress.
    req_at_egress: Option<u64>,
}

impl Fake {
    fn new() -> Self {
        Fake {
            kv: BTreeMap::new(),
            caller: Some(ADMIN.into()),
            now: NOW,
            reply: Egress::Response { code: 200, body: br#"{"choices":[{"message":{"role":"assistant","content":"hi"}}],"usage":{"total_tokens":120}}"#.to_vec() },
            sent: vec![],
            during_egress: None,
            req_at_egress: None,
        }
    }
    fn as_(&mut self, did: &str) -> &mut Self {
        self.caller = Some(did.into());
        self
    }
    fn raw(&self, tail: &str, key: &str) -> Option<&Vec<u8>> {
        self.kv.get(&(self.map(tail), key.as_bytes().to_vec()))
    }
    fn seat(&self, agent: &str) -> Seat {
        serde_json::from_slice(self.raw(MAP_SEATS, agent).unwrap()).unwrap()
    }
    fn pool_ids(&self) -> Vec<String> {
        let m = self.map(MAP_POOLS);
        self.kv.keys().filter(|(mm, _)| *mm == m).map(|(_, k)| String::from_utf8(k.clone()).unwrap()).collect()
    }
    fn pool(&self, id: &str) -> Pool {
        serde_json::from_slice(self.raw(MAP_POOLS, id).unwrap()).unwrap()
    }
}

impl Host for Fake {
    fn map(&self, tail: &str) -> String {
        alloc::format!("z:{}:{}", "f".repeat(40), tail)
    }
    fn kv_get(&mut self, map: &str, key: &[u8]) -> Result<Option<Vec<u8>>, String> {
        Ok(self.kv.get(&(map.to_string(), key.to_vec())).cloned())
    }
    fn kv_put(&mut self, map: &str, key: &[u8], value: &[u8]) -> Result<(), String> {
        self.kv.insert((map.to_string(), key.to_vec()), value.to_vec());
        Ok(())
    }
    fn kv_delete(&mut self, map: &str, key: &[u8]) -> Result<bool, String> {
        Ok(self.kv.remove(&(map.to_string(), key.to_vec())).is_some())
    }
    fn caller(&self) -> Option<String> {
        self.caller.clone()
    }
    fn tenant_did(&self) -> String {
        ADMIN.into()
    }
    fn now_secs(&self) -> u64 {
        self.now
    }
    fn http_post(&mut self, url: &str, headers: Vec<(String, String)>, body: Vec<u8>) -> Egress {
        self.sent.push((url.into(), headers, body));
        if let Some(b) = self.raw(MAP_SEATS, AGENT) {
            self.req_at_egress = Some(serde_json::from_slice::<Seat>(b).unwrap().req_today);
        }
        if let Some(f) = self.during_egress {
            f(self);
        }
        self.reply.clone()
    }
    fn log(&mut self, _msg: &str) {}
}

fn call(f: fn(&mut dyn Host, &[u8]) -> Result<Vec<u8>, String>, h: &mut Fake, v: Value) -> Result<Value, String> {
    f(h, &serde_json::to_vec(&v).unwrap()).map(|b| serde_json::from_slice(&b).unwrap())
}

fn pool_input() -> Value {
    json!({"name":"class 3B","upstream_host":"dashscope-intl.aliyuncs.com","base_path":"/compatible-mode/v1",
           "models":["qwen3.8-flash"],"max_tokens":1000,"cap_req_day":3,"cap_tok_day":20000,"cap_tok_month":30000})
}

fn chat_body() -> Value {
    json!({"model":"qwen3.8-flash","messages":[{"role":"user","content":"hello"}],"stream":true})
}

/// init + pool + sealed key + one active seat for AGENT.
fn setup() -> (Fake, String) {
    let mut h = Fake::new();
    call(handlers::init, &mut h, json!({"org_did": ADMIN})).unwrap();
    let id = call(handlers::create_pool, h.as_(OWNER), pool_input()).unwrap()["pool"].as_str().unwrap().to_string();
    call(handlers::seal_key, h.as_(OWNER), json!({"pool": id, "key": KEY})).unwrap();
    add_seat(&mut h, &id, AGENT, 0);
    (h, id)
}

fn add_seat(h: &mut Fake, pool: &str, agent: &str, idx: u32) {
    let seat = Seat {
        pool: pool.into(), agent_did: agent.into(), member_did: MEMBER.into(), member_label: String::new(),
        key_id: String::new(), idx, status: SeatStatus::Active,
        created_at: NOW, day: 0, req_today: 0, tok_today: 0, month: String::new(), tok_month: 0, tok_total: 0,
        calls_ok: 0, days_active: 0, last_day: None, replaces: None, replaced_by: None,
    };
    let m = h.map(MAP_SEATS);
    h.kv_put(&m, agent.as_bytes(), &serde_json::to_vec(&seat).unwrap()).unwrap();
    let mut p = h.pool(pool);
    p.seats.push(agent.into());
    let m = h.map(MAP_POOLS);
    h.kv_put(&m, pool.as_bytes(), &serde_json::to_vec(&p).unwrap()).unwrap();
}

#[test]
fn init_only_once() {
    let mut h = Fake::new();
    assert!(call(handlers::init, &mut h, json!({"org_did": ADMIN})).is_ok());
    assert!(call(handlers::init, &mut h, json!({"org_did": ADMIN})).unwrap_err().contains("already"));
}

#[test]
fn init_only_by_tenant() {
    let mut h = Fake::new();
    assert!(call(handlers::init, h.as_(OWNER), json!({"org_did": OWNER})).unwrap_err().contains("only the tenant"));
}

#[test]
fn create_pool_bounds_caps() {
    let mut h = Fake::new();
    let mut huge = pool_input();
    huge["max_tokens"] = json!(u64::MAX);
    assert!(call(handlers::create_pool, h.as_(OWNER), huge).unwrap_err().contains("max_tokens"));
}

#[test]
fn parallel_settle_is_not_lost_and_reserve_is_held() {
    let (mut h, id) = setup();
    h.during_egress = Some(|f: &mut Fake| {
        let mut s: Seat = serde_json::from_slice(f.raw(MAP_SEATS, AGENT).unwrap()).unwrap();
        crate::policy::settle(&mut s, 500, true, f.now);
        let m = f.map(MAP_SEATS);
        f.kv_put(&m, AGENT.as_bytes(), &serde_json::to_vec(&s).unwrap()).unwrap();
    });
    call(handlers::chat, h.as_(AGENT), json!({"pool": id, "body": chat_body()})).unwrap();
    assert_eq!(h.req_at_egress, Some(1), "request charged before egress");
    let s = h.seat(AGENT);
    assert_eq!((s.req_today, s.tok_today, s.calls_ok), (2, 620, 2));
}

#[test]
fn late_401_does_not_undo_owner_changes() {
    let (mut h, id) = setup();
    h.reply = Egress::Response { code: 401, body: b"{}".to_vec() };
    h.during_egress = Some(|f: &mut Fake| {
        let id = f.pool_ids()[0].clone();
        let mut p = f.pool(&id);
        p.killed = true;
        p.fp = Some("0000feed".into()); // owner re-sealed a new key meanwhile
        let m = f.map(MAP_POOLS);
        f.kv_put(&m, id.as_bytes(), &serde_json::to_vec(&p).unwrap()).unwrap();
    });
    call(handlers::chat, h.as_(AGENT), json!({"pool": id, "body": chat_body()})).unwrap();
    let p = h.pool(&id);
    assert!(p.killed, "pause kept");
    assert_eq!(p.upstream_state, UpstreamState::Sealed, "new key not marked rejected");
}

#[test]
fn no_seat_reports_seen_caller() {
    let (mut h, id) = setup();
    let r = call(handlers::chat, h.as_(MEMBER), json!({"pool": id, "body": chat_body()})).unwrap();
    assert_eq!(r["seen_caller"], "did:t3n:0000…02");
}

#[test]
fn seal_key_bad_input_does_not_echo() {
    let (mut h, id) = setup();
    let e = call(handlers::seal_key, h.as_(OWNER), json!({"pool": id, "key": 12345678901u64})).unwrap_err();
    assert!(!e.contains("12345678901"), "{e}");
}

#[test]
fn create_pool_owned_by_caller_and_validated() {
    let (h, id) = setup();
    let p = h.pool(&id);
    assert_eq!(p.owner_did, OWNER);
    assert_eq!(p.cap_tok_month, 30000);
    let mut h = Fake::new();
    let mut bad = pool_input();
    bad["upstream_host"] = json!("https://evil.example/v1");
    assert!(call(handlers::create_pool, h.as_(OWNER), bad).is_err());
}

#[test]
fn seal_key_owner_only_and_never_returned() {
    let (mut h, id) = setup();
    assert!(call(handlers::seal_key, h.as_(MEMBER), json!({"pool": id, "key": "sk-x"})).unwrap_err().contains("forbidden"));
    assert!(call(handlers::seal_key, h.as_(ADMIN), json!({"pool": id, "key": "sk-x"})).unwrap_err().contains("forbidden"));
    let out = call(handlers::seal_key, h.as_(OWNER), json!({"pool": id, "key": KEY})).unwrap();
    assert_eq!(out["fp"].as_str().unwrap().len(), 8);
    assert!(!out.to_string().contains(KEY));
    assert_eq!(h.raw(MAP_KEYS, &id).unwrap(), KEY.as_bytes());
    let status = call(handlers::pool_status, h.as_(OWNER), json!({"pool": id})).unwrap();
    assert!(!status.to_string().contains(KEY));
}

#[test]
fn pool_status_access_and_fp_mismatch() {
    let (mut h, id) = setup();
    assert!(call(handlers::pool_status, h.as_(MEMBER), json!({"pool": id})).is_err());
    assert!(call(handlers::pool_status, h.as_(ADMIN), json!({"pool": id})).is_err());
    let ok = call(handlers::pool_status, h.as_(ADMIN), json!({"pool": id, "acting_did": OWNER})).unwrap();
    assert_eq!(ok["pool"]["fp_ok"], true);
    // An out-of-band entrySet swaps the key: the recompute catches it.
    let m = h.map(MAP_KEYS);
    h.kv_put(&m, id.as_bytes(), b"sk-swapped").unwrap();
    let s = call(handlers::pool_status, h.as_(OWNER), json!({"pool": id})).unwrap();
    assert_eq!(s["pool"]["fp_ok"], false);
    assert_eq!(s["pool"]["upstream_state"], "fp_mismatch");
    let r = call(handlers::chat, h.as_(AGENT), json!({"pool": id, "body": chat_body()})).unwrap();
    assert_eq!(r["code"], "keypool_key_changed");
    assert!(h.sent.is_empty());
}

#[test]
fn chat_happy_path_egress_and_settle() {
    let (mut h, id) = setup();
    let r = call(handlers::chat, h.as_(AGENT), json!({"pool": id, "body": chat_body()})).unwrap();
    assert_eq!(r["ok"], true);
    assert_eq!(r["upstream_status"], 200);
    assert_eq!(r["body"]["choices"][0]["message"]["content"], "hi");
    assert_eq!(r["custom"], json!({"pool": id, "seat": "0", "tok": "120"}));
    assert!(!r.to_string().contains(KEY));
    let (url, headers, body) = &h.sent[0];
    assert_eq!(url, "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions");
    assert!(headers.contains(&("Authorization".into(), alloc::format!("Bearer {KEY}"))));
    let sent: Value = serde_json::from_slice(body).unwrap();
    assert_eq!(sent["stream"], false);
    assert_eq!(sent["max_tokens"], 1000);
    let s = h.seat(AGENT);
    assert_eq!((s.req_today, s.tok_today, s.tok_month, s.calls_ok, s.days_active), (1, 120, 120, 1, 1));
    assert_eq!(s.month, "2026-11");
}

#[test]
fn chat_without_seat_or_revoked_never_egresses() {
    let (mut h, id) = setup();
    let r = call(handlers::chat, h.as_(MEMBER), json!({"pool": id, "body": chat_body()})).unwrap();
    assert_eq!(r["code"], "keypool_no_seat");
    let mut s = h.seat(AGENT);
    s.status = SeatStatus::Revoked;
    let m = h.map(MAP_SEATS);
    h.kv_put(&m, AGENT.as_bytes(), &serde_json::to_vec(&s).unwrap()).unwrap();
    let r = call(handlers::chat, h.as_(AGENT), json!({"pool": id, "body": chat_body()})).unwrap();
    assert_eq!((r["status"].as_u64(), r["code"].as_str()), (Some(403), Some("keypool_seat_revoked")));
    assert!(h.sent.is_empty());
}

#[test]
fn daily_request_cap_then_rollover() {
    let (mut h, id) = setup();
    for _ in 0..3 {
        assert_eq!(call(handlers::chat, h.as_(AGENT), json!({"pool": id, "body": chat_body()})).unwrap()["ok"], true);
    }
    let r = call(handlers::chat, h.as_(AGENT), json!({"pool": id, "body": chat_body()})).unwrap();
    assert_eq!((r["status"].as_u64(), r["custom"]["deny"].as_str()), (Some(429), Some("req_day")));
    assert_eq!(r["reset_ms"], 23 * 3600 * 1000);
    assert_eq!(h.sent.len(), 3);
    h.now += 86_400; // next UTC day
    assert_eq!(call(handlers::chat, h.as_(AGENT), json!({"pool": id, "body": chat_body()})).unwrap()["ok"], true);
    let s = h.seat(AGENT);
    assert_eq!((s.req_today, s.days_active, s.tok_month), (1, 2, 480));
}

#[test]
fn pool_month_cap_counts_siblings_but_not_replaced() {
    let (mut h, id) = setup();
    add_seat(&mut h, &id, AGENT2, 1);
    let mut s2 = h.seat(AGENT2);
    s2.month = "2026-11".into();
    s2.tok_month = 29_500;
    let m = h.map(MAP_SEATS);
    h.kv_put(&m, AGENT2.as_bytes(), &serde_json::to_vec(&s2).unwrap()).unwrap();
    let r = call(handlers::chat, h.as_(AGENT), json!({"pool": id, "body": chat_body()})).unwrap();
    assert_eq!((r["code"].as_str(), r["custom"]["deny"].as_str()), (Some("keypool_pool_cap"), Some("pool_month")));
    // Once AGENT2 is marked replaced (its counters moved to a successor), it no longer counts.
    s2.replaced_by = Some(AGENT.into());
    h.kv_put(&m, AGENT2.as_bytes(), &serde_json::to_vec(&s2).unwrap()).unwrap();
    assert_eq!(call(handlers::chat, h.as_(AGENT), json!({"pool": id, "body": chat_body()})).unwrap()["ok"], true);
}

#[test]
fn provider_403_refuses_the_call_but_keeps_the_pool_running() {
    let (mut h, id) = setup();
    h.reply = Egress::Response { code: 403, body: br#"{"error":{"message":"model not enabled for this key"}}"#.to_vec() };
    let r = call(handlers::chat, h.as_(AGENT), json!({"pool": id, "body": chat_body()})).unwrap();
    assert_eq!(r["upstream_status"], 403);
    assert_eq!(h.pool(&id).upstream_state, UpstreamState::Sealed);
}

#[test]
fn provider_rejection_marks_pool_and_scrubs_key() {
    let (mut h, id) = setup();
    h.reply = Egress::Response { code: 401, body: alloc::format!(r#"{{"error":{{"message":"Incorrect API key provided: {KEY}"}}}}"#).into_bytes() };
    let r = call(handlers::chat, h.as_(AGENT), json!({"pool": id, "body": chat_body()})).unwrap();
    assert_eq!(r["upstream_status"], 401);
    assert!(!r.to_string().contains(KEY));
    assert_eq!(r["body"]["error"]["message"], "The provider refused the request (HTTP 401).");
    assert_eq!(h.pool(&id).upstream_state, UpstreamState::Rejected);
    let r = call(handlers::chat, h.as_(AGENT), json!({"pool": id, "body": chat_body()})).unwrap();
    assert_eq!(r["code"], "keypool_upstream_rejected");
    assert_eq!(h.sent.len(), 1);
}

#[test]
fn egress_failure_charges_reserve() {
    let (mut h, id) = setup();
    h.reply = Egress::Failed("timeout".into());
    let r = call(handlers::chat, h.as_(AGENT), json!({"pool": id, "body": chat_body()})).unwrap();
    assert_eq!((r["status"].as_u64(), r["code"].as_str()), (Some(504), Some("keypool_upstream_unreachable")));
    let s = h.seat(AGENT);
    assert_eq!((s.req_today, s.calls_ok, s.days_active), (1, 0, 0));
    assert!(s.tok_today > 1000, "reserve = body bytes + max_tokens");
}

#[test]
fn killed_pool_refuses() {
    let (mut h, id) = setup();
    let mut p = h.pool(&id);
    p.killed = true;
    let m = h.map(MAP_POOLS);
    h.kv_put(&m, id.as_bytes(), &serde_json::to_vec(&p).unwrap()).unwrap();
    let r = call(handlers::chat, h.as_(AGENT), json!({"pool": id, "body": chat_body()})).unwrap();
    assert_eq!(r["code"], "keypool_pool_paused");
    assert!(h.sent.is_empty());
}

/// The compiled interface must export only these functions: nothing that reads `kp-keys` back.
#[test]
fn wit_exports_are_the_allowlist() {
    let wit = include_str!("../wit/world.wit");
    let iface = wit.split("interface contracts").nth(1).unwrap();
    let exported: Vec<&str> = iface
        .lines()
        .filter_map(|l| l.trim().split_once(':').filter(|(_, r)| r.trim_start().starts_with("func(")).map(|(n, _)| n.trim()))
        .collect();
    assert_eq!(
        exported,
        [
            "init", "create-pool", "seal-key", "pool-status", "chat", "open-invite", "claim-seat", "owner-ticket",
            "member-ticket", "redeem-ticket", "begin-join", "record-agent", "bind-seat", "confirm-delivery",
            "revoke-seat", "reissue-seat", "kill-pool", "unkill-pool", "set-caps", "seat-status", "seat-export",
            "note-topup",
        ]
    );
    for imp in ["signing", "user-profile", "outbox", "http-with-placeholders"] {
        assert!(!wit.contains(&alloc::format!("/{imp}@")), "unexpected import {imp}");
    }
}

// ---- enrollment, tickets, join state machine, revoke / re-issue, owner controls ---------------

use crate::enroll;
use sha2::{Digest, Sha256};

const MEMBER2: &str = "did:t3n:0000000000000000000000000000000000000003";
const STRANGER: &str = "did:t3n:0000000000000000000000000000000000000009";
const CODE: &str = "inviteCode_0123456789abcdef";

fn nonce(n: u8) -> String {
    alloc::format!("nonce-{:0>24}", n)
}

fn nh(n: u8) -> String {
    hex::encode(Sha256::digest(nonce(n).as_bytes()))
}

/// init + sealed pool + an open invite (2 seats).
fn invite_setup() -> (Fake, String) {
    let mut h = Fake::new();
    call(handlers::init, &mut h, json!({"org_did": ADMIN})).unwrap();
    let id = call(handlers::create_pool, h.as_(OWNER), pool_input()).unwrap()["pool"].as_str().unwrap().to_string();
    call(handlers::seal_key, h.as_(OWNER), json!({"pool": id, "key": KEY})).unwrap();
    call(enroll::open_invite, h.as_(OWNER), json!({"pool": id, "code": CODE, "seats": 2})).unwrap();
    (h, id)
}

/// Full join for `member` → seat bound to `agent`.
fn join(h: &mut Fake, id: &str, member: &str, agent: &str, n: u8) {
    let r = call(enroll::claim_seat, h.as_(member), json!({"code": CODE, "nonce_hash": nh(n)})).unwrap();
    assert_eq!(r["ok"], true, "{r}");
    let r = call(enroll::redeem_ticket, h.as_(ADMIN), json!({"nonce": nonce(n)})).unwrap();
    assert_eq!(r["did"], member);
    mint(h, id, member, agent);
}

fn mint(h: &mut Fake, id: &str, member: &str, agent: &str) -> Value {
    let r = call(enroll::begin_join, h.as_(ADMIN), json!({"pool": id, "acting_did": member})).unwrap();
    assert_eq!(r["ok"], true, "{r}");
    call(enroll::record_agent, h.as_(ADMIN), json!({"pool": id, "acting_did": member, "agent_did": agent})).unwrap();
    call(enroll::bind_seat, h.as_(ADMIN), json!({"pool": id, "acting_did": member, "agent_did": agent,
        "member_label": "r***@gmail.com", "key_id": "0123456789abcdef"})).unwrap();
    r
}

#[test]
fn invite_claim_ticket_redeem_once() {
    let (mut h, id) = invite_setup();
    let r = call(enroll::claim_seat, h.as_(MEMBER), json!({"code": CODE, "nonce_hash": nh(1)})).unwrap();
    assert_eq!(r["pool"], id.as_str());
    // The code itself is never stored, only its hash.
    assert!(h.kv.keys().all(|(_, k)| k != CODE.as_bytes()));
    // A second claim by the same DID is refused; the ticket redeems once, by the admin only.
    let again = call(enroll::claim_seat, h.as_(MEMBER), json!({"code": CODE, "nonce_hash": nh(2)})).unwrap();
    assert_eq!(again["code"], "keypool_already_enrolled");
    assert!(call(enroll::redeem_ticket, h.as_(MEMBER), json!({"nonce": nonce(1)})).is_err());
    let t = call(enroll::redeem_ticket, h.as_(ADMIN), json!({"nonce": nonce(1)})).unwrap();
    assert_eq!((t["did"].as_str(), t["role"].as_str()), (Some(MEMBER), Some("member")));
    let t2 = call(enroll::redeem_ticket, h.as_(ADMIN), json!({"nonce": nonce(1)})).unwrap();
    assert_eq!(t2["code"], "keypool_ticket_unknown");
}

#[test]
fn invite_seat_limit_expiry_and_bad_code() {
    let (mut h, _id) = invite_setup();
    call(enroll::claim_seat, h.as_(MEMBER), json!({"code": CODE, "nonce_hash": nh(1)})).unwrap();
    call(enroll::claim_seat, h.as_(MEMBER2), json!({"code": CODE, "nonce_hash": nh(2)})).unwrap();
    let full = call(enroll::claim_seat, h.as_(STRANGER), json!({"code": CODE, "nonce_hash": nh(3)})).unwrap();
    assert_eq!(full["code"], "keypool_invite_full");
    let bad = call(enroll::claim_seat, h.as_(STRANGER), json!({"code": "wrongCode_0123456789abcdef", "nonce_hash": nh(4)})).unwrap();
    assert_eq!(bad["code"], "keypool_invite_unknown");
    let (mut h, _) = invite_setup();
    h.now += 72 * 3600;
    let exp = call(enroll::claim_seat, h.as_(MEMBER), json!({"code": CODE, "nonce_hash": nh(1)})).unwrap();
    assert_eq!(exp["code"], "keypool_invite_expired");
}

#[test]
fn ticket_expires_after_five_minutes() {
    let (mut h, _) = invite_setup();
    call(enroll::claim_seat, h.as_(MEMBER), json!({"code": CODE, "nonce_hash": nh(1)})).unwrap();
    h.now += enroll::TICKET_TTL_SECS;
    let t = call(enroll::redeem_ticket, h.as_(ADMIN), json!({"nonce": nonce(1)})).unwrap();
    assert_eq!(t["code"], "keypool_ticket_expired");
}

#[test]
fn owner_and_member_tickets_check_the_caller() {
    let (mut h, id) = invite_setup();
    assert!(call(enroll::owner_ticket, h.as_(STRANGER), json!({"pool": id, "nonce_hash": nh(1)})).is_err());
    call(enroll::owner_ticket, h.as_(OWNER), json!({"pool": id, "nonce_hash": nh(1)})).unwrap();
    let t = call(enroll::redeem_ticket, h.as_(ADMIN), json!({"nonce": nonce(1)})).unwrap();
    assert_eq!((t["did"].as_str(), t["role"].as_str()), (Some(OWNER), Some("owner")));
    // Returning member: only with an enrollment.
    assert!(call(enroll::member_ticket, h.as_(MEMBER), json!({"pool": id, "nonce_hash": nh(2)})).is_err());
    join(&mut h, &id, MEMBER, AGENT, 3);
    call(enroll::member_ticket, h.as_(MEMBER), json!({"pool": id, "nonce_hash": nh(4)})).unwrap();
    // A reused nonce hash cannot overwrite a live ticket.
    assert!(call(enroll::member_ticket, h.as_(MEMBER), json!({"pool": id, "nonce_hash": nh(4)})).is_err());
}

#[test]
fn open_invite_owner_only_and_bounded() {
    let (mut h, id) = invite_setup();
    assert!(call(enroll::open_invite, h.as_(STRANGER), json!({"pool": id, "code": "x".repeat(30)})).is_err());
    assert!(call(enroll::open_invite, h.as_(OWNER), json!({"pool": id, "code": "short"})).is_err());
    assert!(call(enroll::open_invite, h.as_(OWNER), json!({"pool": id, "code": "y".repeat(30), "seats": 51})).is_err());
    assert!(call(enroll::open_invite, h.as_(OWNER), json!({"pool": id, "code": CODE})).is_err(), "reused code");
    // Admin relaying for the owner (acting_did = owner) works; for anyone else it does not.
    call(enroll::open_invite, h.as_(ADMIN), json!({"pool": id, "code": "z".repeat(30), "acting_did": OWNER})).unwrap();
    assert!(call(enroll::open_invite, h.as_(ADMIN), json!({"pool": id, "code": "w".repeat(30), "acting_did": STRANGER})).is_err());
}

#[test]
fn join_binds_a_seat_that_can_chat() {
    let (mut h, id) = invite_setup();
    join(&mut h, &id, MEMBER, AGENT, 1);
    let s = h.seat(AGENT);
    assert_eq!((s.member_did.as_str(), s.status.clone(), s.idx), (MEMBER, SeatStatus::Active, 0));
    assert_eq!(h.pool(&id).seats, vec![AGENT.to_string()]);
    let r = call(handlers::chat, h.as_(AGENT), json!({"pool": id, "body": chat_body()})).unwrap();
    assert_eq!(r["ok"], true, "{r}");
    // The member DID (pii_did path) resolves to the same seat.
    let r = call(handlers::chat, h.as_(MEMBER), json!({"pool": id, "body": chat_body()})).unwrap();
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(h.seat(AGENT).req_today, 2);
    // A stranger's DID resolves to nothing.
    let r = call(handlers::chat, h.as_(STRANGER), json!({"pool": id, "body": chat_body()})).unwrap();
    assert_eq!(r["code"], "keypool_no_seat");
}

#[test]
fn join_replay_and_concurrency_refused() {
    let (mut h, id) = invite_setup();
    call(enroll::claim_seat, h.as_(MEMBER), json!({"code": CODE, "nonce_hash": nh(1)})).unwrap();
    // Not enrolled → refused; admin only.
    let r = call(enroll::begin_join, h.as_(ADMIN), json!({"pool": id, "acting_did": STRANGER})).unwrap();
    assert_eq!(r["code"], "keypool_not_enrolled");
    assert!(call(enroll::begin_join, h.as_(MEMBER), json!({"pool": id, "acting_did": MEMBER})).is_err());
    call(enroll::begin_join, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER})).unwrap();
    let busy = call(enroll::begin_join, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER})).unwrap();
    assert_eq!(busy["code"], "keypool_join_in_progress");
    // bind refuses an agent that was not recorded.
    assert!(call(enroll::bind_seat, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER, "agent_did": AGENT})).is_err());
    call(enroll::record_agent, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER, "agent_did": AGENT})).unwrap();
    assert!(call(enroll::record_agent, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER, "agent_did": AGENT2})).is_err());
    call(enroll::bind_seat, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER, "agent_did": AGENT})).unwrap();
    call(enroll::confirm_delivery, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER})).unwrap();
    // Delivered → a replay never mints a second seat.
    let r = call(enroll::begin_join, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER})).unwrap();
    assert_eq!(r["code"], "keypool_already_joined");
}

#[test]
fn crashed_join_restarts_after_two_minutes_and_deletes_the_stray_agent() {
    let (mut h, id) = invite_setup();
    call(enroll::claim_seat, h.as_(MEMBER), json!({"code": CODE, "nonce_hash": nh(1)})).unwrap();
    call(enroll::begin_join, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER})).unwrap();
    call(enroll::record_agent, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER, "agent_did": AGENT})).unwrap();
    h.now += enroll::MINT_STALE_SECS;
    let r = call(enroll::begin_join, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER})).unwrap();
    assert_eq!(r["delete_agents"], json!([AGENT]));
    call(enroll::record_agent, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER, "agent_did": AGENT2})).unwrap();
    call(enroll::bind_seat, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER, "agent_did": AGENT2})).unwrap();
    assert_eq!(h.pool(&id).seats, vec![AGENT2.to_string()]);
}

#[test]
fn lost_response_remints_once_and_moves_counters() {
    let (mut h, id) = invite_setup();
    join(&mut h, &id, MEMBER, AGENT, 1);
    call(handlers::chat, h.as_(AGENT), json!({"pool": id, "body": chat_body()})).unwrap();
    let before = h.seat(AGENT);
    // Undelivered → one re-mint: old seat revoked, its counters move, the API deletes the old agent.
    let r = mint(&mut h, &id, MEMBER, AGENT2);
    assert_eq!(r["delete_agents"], json!([AGENT]));
    let (old, new) = (h.seat(AGENT), h.seat(AGENT2));
    assert_eq!(old.status, SeatStatus::Revoked);
    assert_eq!(old.replaced_by.as_deref(), Some(AGENT2));
    assert_eq!((new.req_today, new.tok_month, new.replaces.as_deref()), (before.req_today, before.tok_month, Some(AGENT)));
    // Old key refused, new key works; a second lost response is not re-minted.
    let r = call(handlers::chat, h.as_(AGENT), json!({"pool": id, "body": chat_body()})).unwrap();
    assert_eq!(r["code"], "keypool_seat_revoked");
    let r = call(enroll::begin_join, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER})).unwrap();
    assert_eq!(r["code"], "keypool_already_joined");
}

#[test]
fn revoke_stops_only_that_seat_and_keeps_the_fingerprint() {
    let (mut h, id) = invite_setup();
    join(&mut h, &id, MEMBER, AGENT, 1);
    join(&mut h, &id, MEMBER2, AGENT2, 2);
    let fp = h.pool(&id).fp.clone();
    assert!(call(enroll::revoke_seat, h.as_(STRANGER), json!({"pool": id, "agent_did": AGENT})).is_err());
    call(enroll::revoke_seat, h.as_(OWNER), json!({"pool": id, "agent_did": AGENT})).unwrap();
    call(enroll::revoke_seat, h.as_(ADMIN), json!({"pool": id, "agent_did": AGENT, "acting_did": OWNER})).unwrap(); // idempotent
    let r = call(handlers::chat, h.as_(AGENT), json!({"pool": id, "body": chat_body()})).unwrap();
    assert_eq!(r["code"], "keypool_seat_revoked");
    let r = call(handlers::chat, h.as_(AGENT2), json!({"pool": id, "body": chat_body()})).unwrap();
    assert_eq!(r["ok"], true);
    assert_eq!(h.pool(&id).fp, fp);
    // A revoked member cannot rejoin by themselves.
    let r = call(enroll::begin_join, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER})).unwrap();
    assert_eq!(r["code"], "keypool_seat_revoked");
}

#[test]
fn reissue_reopens_the_member_with_counters_carried() {
    let (mut h, id) = invite_setup();
    join(&mut h, &id, MEMBER, AGENT, 1);
    call(enroll::confirm_delivery, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER})).unwrap();
    call(handlers::chat, h.as_(AGENT), json!({"pool": id, "body": chat_body()})).unwrap();
    call(enroll::reissue_seat, h.as_(OWNER), json!({"pool": id, "agent_did": AGENT})).unwrap();
    call(enroll::reissue_seat, h.as_(OWNER), json!({"pool": id, "agent_did": AGENT})).unwrap(); // idempotent
    let r = mint(&mut h, &id, MEMBER, AGENT2);
    assert_eq!(r["replaces"], AGENT);
    assert_eq!(h.seat(AGENT2).req_today, 1);
    // The pool's month total counts the tokens once, not twice.
    let st = call(handlers::pool_status, h.as_(OWNER), json!({"pool": id})).unwrap();
    assert_eq!(st["pool"]["tok_month_total"], h.seat(AGENT2).tok_month);
}

#[test]
fn kill_switch_and_set_caps() {
    let (mut h, id) = invite_setup();
    join(&mut h, &id, MEMBER, AGENT, 1);
    assert!(call(enroll::kill_pool, h.as_(MEMBER), json!({"pool": id})).is_err());
    call(enroll::kill_pool, h.as_(OWNER), json!({"pool": id})).unwrap();
    let r = call(handlers::chat, h.as_(AGENT), json!({"pool": id, "body": chat_body()})).unwrap();
    assert_eq!(r["code"], "keypool_pool_paused");
    call(enroll::unkill_pool, h.as_(OWNER), json!({"pool": id})).unwrap();
    // Cap raise (the top-up path) lets an exhausted seat continue.
    for _ in 0..3 {
        call(handlers::chat, h.as_(AGENT), json!({"pool": id, "body": chat_body()})).unwrap();
    }
    let r = call(handlers::chat, h.as_(AGENT), json!({"pool": id, "body": chat_body()})).unwrap();
    assert_eq!(r["status"], 429);
    assert!(call(enroll::set_caps, h.as_(OWNER), json!({"pool": id, "cap_req_day": 0})).is_err());
    call(enroll::set_caps, h.as_(OWNER), json!({"pool": id, "cap_req_day": 5})).unwrap();
    let r = call(handlers::chat, h.as_(AGENT), json!({"pool": id, "body": chat_body()})).unwrap();
    assert_eq!(r["ok"], true, "{r}");
}

#[test]
fn seat_status_for_agent_member_and_admin_only() {
    let (mut h, id) = invite_setup();
    join(&mut h, &id, MEMBER, AGENT, 1);
    for who in [AGENT, MEMBER] {
        let r = call(enroll::seat_status, h.as_(who), json!({"pool": id})).unwrap();
        assert_eq!(r["seat"]["agent_did"], AGENT);
        assert_eq!(r["pool"]["models"], json!(["qwen3.8-flash"]));
    }
    let r = call(enroll::seat_status, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER})).unwrap();
    assert_eq!(r["enrollment"]["state"], "bound");
    assert!(call(enroll::seat_status, h.as_(STRANGER), json!({"pool": id})).is_err());
    let text = serde_json::to_string(&r).unwrap();
    assert!(!text.contains(KEY) && !text.contains("r***@"));
}

#[test]
fn seat_export_admin_only_no_labels() {
    let (mut h, id) = invite_setup();
    join(&mut h, &id, MEMBER, AGENT, 1);
    call(handlers::chat, h.as_(AGENT), json!({"pool": id, "body": chat_body()})).unwrap();
    assert!(call(enroll::seat_export, h.as_(OWNER), json!({})).is_err());
    let r = call(enroll::seat_export, h.as_(ADMIN), json!({})).unwrap();
    let rows = r["seats"].as_array().unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!((rows[0]["member_did"].as_str(), rows[0]["calls_ok"].as_u64()), (Some(MEMBER), Some(1)));
    let text = serde_json::to_string(&r).unwrap();
    assert!(!text.contains("r***@") && !text.contains(KEY) && !text.contains("0123456789abcdef\""));
}

#[test]
fn two_owners_cannot_act_on_each_others_pools() {
    let (mut h, id) = invite_setup();
    let other = call(handlers::create_pool, h.as_(MEMBER2), pool_input()).unwrap()["pool"].as_str().unwrap().to_string();
    for (pool, who) in [(&id, MEMBER2), (&other, OWNER)] {
        assert!(call(enroll::kill_pool, h.as_(ADMIN), json!({"pool": pool, "acting_did": who})).is_err());
        assert!(call(handlers::pool_status, h.as_(ADMIN), json!({"pool": pool, "acting_did": who})).is_err());
        assert!(call(enroll::set_caps, h.as_(who), json!({"pool": pool, "cap_req_day": 9})).is_err());
    }
}

// ---- QA round 1 (P1b) -------------------------------------------------------------------------

#[test]
fn revoke_after_reissue_closes_the_reopened_enrollment() {
    let (mut h, id) = invite_setup();
    join(&mut h, &id, MEMBER, AGENT, 1);
    call(enroll::confirm_delivery, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER})).unwrap();
    call(enroll::reissue_seat, h.as_(OWNER), json!({"pool": id, "agent_did": AGENT})).unwrap();
    call(enroll::revoke_seat, h.as_(OWNER), json!({"pool": id, "agent_did": AGENT})).unwrap();
    let r = call(enroll::begin_join, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER})).unwrap();
    assert_eq!(r["code"], "keypool_seat_revoked");
}

#[test]
fn revoke_during_a_remint_lists_the_new_agent_and_blocks_the_bind() {
    let (mut h, id) = invite_setup();
    join(&mut h, &id, MEMBER, AGENT, 1);
    // Lost response → re-mint in progress, new agent recorded but not bound.
    call(enroll::begin_join, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER})).unwrap();
    call(enroll::record_agent, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER, "agent_did": AGENT2})).unwrap();
    let r = call(enroll::revoke_seat, h.as_(OWNER), json!({"pool": id, "agent_did": AGENT})).unwrap();
    assert_eq!(r["delete_agents"], json!([AGENT2]));
    assert!(call(enroll::bind_seat, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER, "agent_did": AGENT2})).is_err());
}

#[test]
fn failed_stale_delete_is_listed_again_until_record_agent() {
    let (mut h, id) = invite_setup();
    call(enroll::claim_seat, h.as_(MEMBER), json!({"code": CODE, "nonce_hash": nh(1)})).unwrap();
    call(enroll::begin_join, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER})).unwrap();
    call(enroll::record_agent, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER, "agent_did": AGENT})).unwrap();
    h.now += enroll::MINT_STALE_SECS;
    let r = call(enroll::begin_join, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER})).unwrap();
    assert_eq!(r["delete_agents"], json!([AGENT]));
    // The API's delete failed and it stopped; the next attempt still lists the stray agent.
    h.now += enroll::MINT_STALE_SECS;
    let r = call(enroll::begin_join, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER})).unwrap();
    assert_eq!(r["delete_agents"], json!([AGENT]));
    call(enroll::record_agent, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER, "agent_did": AGENT2})).unwrap();
    call(enroll::bind_seat, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER, "agent_did": AGENT2})).unwrap();
    let e: Enrollment = serde_json::from_slice(h.raw(MAP_ENROLL, &enroll::enroll_key(&id, MEMBER)).unwrap()).unwrap();
    assert!(e.pending_delete.is_empty());
}

#[test]
fn org_credit_bounds_pools_seats_and_topups() {
    let mut h = Fake::new();
    call(handlers::init, &mut h, json!({"org_did": ADMIN, "max_seats": 1, "max_pool_topup": 100})).unwrap();
    for n in 0..3 {
        h.now += n; // distinct pool ids
        call(handlers::create_pool, h.as_(OWNER), pool_input()).unwrap();
    }
    h.now += 10;
    assert!(call(handlers::create_pool, h.as_(OWNER), pool_input()).unwrap_err().contains("at most 3"));
    let id = h.pool_ids()[0].clone();
    call(handlers::seal_key, h.as_(OWNER), json!({"pool": id, "key": KEY})).unwrap();
    call(enroll::open_invite, h.as_(OWNER), json!({"pool": id, "code": CODE})).unwrap();
    join(&mut h, &id, MEMBER, AGENT, 1);
    call(enroll::claim_seat, h.as_(MEMBER2), json!({"code": CODE, "nonce_hash": nh(2)})).unwrap();
    let r = call(enroll::begin_join, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER2})).unwrap();
    assert_eq!(r["code"], "keypool_capacity");
    // Top-up ledger: 60 + 40 fits, one more credit does not; never for another pool's seat.
    for amt in [60, 40] {
        assert_eq!(call(enroll::note_topup, h.as_(OWNER), json!({"pool": id, "agent_did": AGENT, "amount": amt})).unwrap()["ok"], true);
    }
    let r = call(enroll::note_topup, h.as_(OWNER), json!({"pool": id, "agent_did": AGENT, "amount": 1})).unwrap();
    assert_eq!(r["code"], "keypool_topup_limit");
    let other = h.pool_ids()[1].clone();
    assert!(call(enroll::note_topup, h.as_(OWNER), json!({"pool": other, "agent_did": AGENT, "amount": 1})).is_err());
    assert!(call(enroll::note_topup, h.as_(MEMBER), json!({"pool": id, "agent_did": AGENT, "amount": 1})).is_err());
}

#[test]
fn long_labels_are_cut_on_a_char_boundary_not_refused() {
    let (mut h, id) = invite_setup();
    call(enroll::claim_seat, h.as_(MEMBER), json!({"code": CODE, "nonce_hash": nh(1)})).unwrap();
    call(enroll::begin_join, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER})).unwrap();
    call(enroll::record_agent, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER, "agent_did": AGENT})).unwrap();
    call(enroll::bind_seat, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER, "agent_did": AGENT, "member_label": "日本語".repeat(10)})).unwrap();
    let l = h.seat(AGENT).member_label;
    assert!(l.len() <= 64 && l.starts_with("日本語"));
}

#[test]
fn owners_cannot_touch_seats_or_invites_of_other_pools() {
    let (mut h, id) = invite_setup();
    join(&mut h, &id, MEMBER, AGENT, 1);
    let other = call(handlers::create_pool, h.as_(MEMBER2), pool_input()).unwrap()["pool"].as_str().unwrap().to_string();
    for f in [enroll::revoke_seat, enroll::reissue_seat] {
        // The other owner, on the seat's pool or on their own pool, is refused.
        assert!(call(f, h.as_(MEMBER2), json!({"pool": id, "agent_did": AGENT})).is_err());
        assert!(call(f, h.as_(MEMBER2), json!({"pool": other, "agent_did": AGENT})).is_err());
        assert!(call(f, h.as_(ADMIN), json!({"pool": id, "agent_did": AGENT, "acting_did": MEMBER2})).is_err());
    }
    assert!(call(enroll::open_invite, h.as_(MEMBER2), json!({"pool": id, "code": "q".repeat(30)})).is_err());
    assert_eq!(h.seat(AGENT).status, SeatStatus::Active);
}

#[test]
fn join_refused_on_a_paused_pool_and_counters_carry_tok_today() {
    let (mut h, id) = invite_setup();
    call(enroll::claim_seat, h.as_(MEMBER), json!({"code": CODE, "nonce_hash": nh(1)})).unwrap();
    call(enroll::kill_pool, h.as_(OWNER), json!({"pool": id})).unwrap();
    let r = call(enroll::begin_join, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER})).unwrap();
    assert_eq!(r["code"], "keypool_pool_paused");
    call(enroll::unkill_pool, h.as_(OWNER), json!({"pool": id})).unwrap();
    mint(&mut h, &id, MEMBER, AGENT);
    call(handlers::chat, h.as_(AGENT), json!({"pool": id, "body": chat_body()})).unwrap();
    let before = h.seat(AGENT);
    mint(&mut h, &id, MEMBER, AGENT2); // lost-response re-mint, same day
    let after = h.seat(AGENT2);
    assert_eq!((after.day, after.tok_today, after.month.as_str()), (before.day, before.tok_today, before.month.as_str()));
    // Next day: the carried day counters roll to zero, the month total stays.
    h.now += 86_400;
    let st = call(enroll::seat_status, h.as_(AGENT2), json!({"pool": id})).unwrap();
    assert_eq!((st["seat"]["req_today"].as_u64(), st["seat"]["tok_month"].as_u64()), (Some(0), Some(before.tok_month)));
}

// ---- QA round 2 (P1b) -------------------------------------------------------------------------

fn set_reserved(h: &mut Fake, id: &str, n: u32) {
    let mut p = h.pool(id);
    p.reserved = n;
    let m = h.map(MAP_POOLS);
    h.kv_put(&m, id.as_bytes(), &serde_json::to_vec(&p).unwrap()).unwrap();
}

#[test]
fn reissue_works_on_a_revoked_seat_and_is_not_stranded_by_a_full_pool() {
    let (mut h, id) = invite_setup();
    join(&mut h, &id, MEMBER, AGENT, 1);
    call(enroll::revoke_seat, h.as_(OWNER), json!({"pool": id, "agent_did": AGENT})).unwrap();
    // Pool now "full" for fresh joins; the owner's re-issue of the revoked seat still completes.
    set_reserved(&mut h, &id, enroll::MAX_POOL_SEATS as u32);
    let r = call(enroll::reissue_seat, h.as_(OWNER), json!({"pool": id, "agent_did": AGENT})).unwrap();
    assert_eq!(r["status"], "reopened");
    let r = mint(&mut h, &id, MEMBER, AGENT2);
    assert_eq!(r["replaces"], AGENT);
    call(enroll::claim_seat, h.as_(MEMBER2), json!({"code": CODE, "nonce_hash": nh(5)})).unwrap();
    let r = call(enroll::begin_join, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER2})).unwrap();
    assert_eq!(r["code"], "keypool_pool_full");
}

#[test]
fn concurrent_fresh_joins_reserve_slots_before_bind() {
    let (mut h, id) = invite_setup();
    set_reserved(&mut h, &id, enroll::MAX_POOL_SEATS as u32 - 1);
    call(enroll::claim_seat, h.as_(MEMBER), json!({"code": CODE, "nonce_hash": nh(1)})).unwrap();
    call(enroll::claim_seat, h.as_(MEMBER2), json!({"code": CODE, "nonce_hash": nh(2)})).unwrap();
    assert_eq!(call(enroll::begin_join, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER})).unwrap()["ok"], true);
    let r = call(enroll::begin_join, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER2})).unwrap();
    assert_eq!(r["code"], "keypool_pool_full");
    // Binding converts the reservation into a seat (no double count).
    call(enroll::record_agent, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER, "agent_did": AGENT})).unwrap();
    call(enroll::bind_seat, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER, "agent_did": AGENT})).unwrap();
    let p = h.pool(&id);
    assert_eq!((p.seats.len(), p.reserved), (1, enroll::MAX_POOL_SEATS as u32 - 1));
}

#[test]
fn reissue_refused_up_front_at_the_global_budget() {
    let mut h = Fake::new();
    call(handlers::init, &mut h, json!({"org_did": ADMIN, "max_seats": 1})).unwrap();
    let id = call(handlers::create_pool, h.as_(OWNER), pool_input()).unwrap()["pool"].as_str().unwrap().to_string();
    call(handlers::seal_key, h.as_(OWNER), json!({"pool": id, "key": KEY})).unwrap();
    call(enroll::open_invite, h.as_(OWNER), json!({"pool": id, "code": CODE})).unwrap();
    join(&mut h, &id, MEMBER, AGENT, 1);
    let r = call(enroll::reissue_seat, h.as_(OWNER), json!({"pool": id, "agent_did": AGENT})).unwrap();
    assert_eq!(r["code"], "keypool_capacity");
    assert_eq!(h.seat(AGENT).status, SeatStatus::Active, "nothing revoked when refused");
}

#[test]
fn global_topup_budget_and_refused_pool_leaves_nothing() {
    let mut h = Fake::new();
    call(handlers::init, &mut h, json!({"org_did": ADMIN, "max_total_topup": 50})).unwrap();
    for n in 0..3 {
        h.now += n + 1;
        call(handlers::create_pool, h.as_(OWNER), pool_input()).unwrap();
    }
    h.now += 10;
    assert!(call(handlers::create_pool, h.as_(OWNER), pool_input()).is_err());
    assert_eq!(h.pool_ids().len(), 3, "a refused create-pool writes no pool");
    let id = h.pool_ids()[0].clone();
    call(handlers::seal_key, h.as_(OWNER), json!({"pool": id, "key": KEY})).unwrap();
    call(enroll::open_invite, h.as_(OWNER), json!({"pool": id, "code": CODE})).unwrap();
    join(&mut h, &id, MEMBER, AGENT, 1);
    assert_eq!(call(enroll::note_topup, h.as_(OWNER), json!({"pool": id, "agent_did": AGENT, "amount": 50})).unwrap()["ok"], true);
    let r = call(enroll::note_topup, h.as_(OWNER), json!({"pool": id, "agent_did": AGENT, "amount": 1})).unwrap();
    assert_eq!(r["code"], "keypool_topup_budget");
}

// ---- QA round 3 (P1b) -------------------------------------------------------------------------

#[test]
fn reissue_reserves_the_global_seat_and_lists_the_old_agent_for_the_next_join() {
    let mut h = Fake::new();
    call(handlers::init, &mut h, json!({"org_did": ADMIN, "max_seats": 3})).unwrap();
    let id = call(handlers::create_pool, h.as_(OWNER), pool_input()).unwrap()["pool"].as_str().unwrap().to_string();
    call(handlers::seal_key, h.as_(OWNER), json!({"pool": id, "key": KEY})).unwrap();
    call(enroll::open_invite, h.as_(OWNER), json!({"pool": id, "code": CODE})).unwrap();
    join(&mut h, &id, MEMBER, AGENT, 1); // minted 1
    join(&mut h, &id, MEMBER2, AGENT2, 2); // minted 2
    // Two re-issues while one global seat is left: the first reserves it, the second is refused
    // up front (its seat keeps working).
    let r = call(enroll::reissue_seat, h.as_(OWNER), json!({"pool": id, "agent_did": AGENT})).unwrap();
    assert_eq!(r["delete_agents"], json!([AGENT]));
    let r2 = call(enroll::reissue_seat, h.as_(OWNER), json!({"pool": id, "agent_did": AGENT2})).unwrap();
    assert_eq!(r2["code"], "keypool_capacity");
    assert_eq!(h.seat(AGENT2).status, SeatStatus::Active);
    // The member's rejoin is not counted twice and deletes the old agent first.
    let r = call(enroll::begin_join, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER})).unwrap();
    assert_eq!(r["delete_agents"], json!([AGENT]));
    let minted: u32 = serde_json::from_slice(h.raw(MAP_INDEX, "seats_minted").unwrap()).unwrap();
    assert_eq!(minted, 3);
}

// ---- a2a r03 (arch lens) ----------------------------------------------------------------------

/// The JSON escape of the key's first byte, built at run time (a backslash, `u`, 4 hex digits), so
/// the test body really holds the escaped form and not the key itself.
fn escaped_first_char() -> String {
    alloc::format!("{}u{:04x}", char::from(92u8), KEY.as_bytes()[0])
}

#[test]
fn key_echoed_in_a_json_escape_is_scrubbed_after_decoding() {
    let (mut h, id) = setup();
    let (esc, tail) = (escaped_first_char(), &KEY[1..]);
    let body = alloc::format!(r#"{{"choices":[{{"message":{{"role":"assistant","content":"x {esc}{tail} y"}}}}],"usage":{{"total_tokens":10}}}}"#);
    assert!(!body.contains(KEY) && body.contains(&esc), "the raw bytes hold only the escaped form");
    h.reply = Egress::Response { code: 200, body: body.into_bytes() };
    let r = call(handlers::chat, h.as_(AGENT), json!({"pool": id, "body": chat_body()})).unwrap();
    assert!(!r.to_string().contains(KEY), "{r}");
    assert_eq!(r["body"]["choices"][0]["message"]["content"], "x [sealed] y");
}

#[test]
fn provider_error_text_never_reaches_the_member() {
    let (mut h, id) = setup();
    let (esc, tail) = (escaped_first_char(), &KEY[1..]);
    let pad = "p".repeat(481);
    // An escaped echo, a key cut by any truncation, and identifiers that are or carry key fragments.
    for (msg, typ, code) in [
        (alloc::format!("bad key {esc}{tail}"), "invalid_request_error".to_string(), "invalid_api_key".to_string()),
        (alloc::format!("{pad}{KEY}"), KEY[..12].to_string(), alloc::format!("x{}", &KEY[4..14])),
    ] {
        h.reply = Egress::Response { code: 400, body: alloc::format!(r#"{{"error":{{"message":"{msg}","param":"{KEY}","type":"{typ}","code":"{code}"}}}}"#).into_bytes() };
        let r = call(handlers::chat, h.as_(AGENT), json!({"pool": id, "body": chat_body()})).unwrap();
        let out = r.to_string();
        assert!(!out.contains(&KEY[..8]) && !out.contains(&KEY[KEY.len() - 8..]), "no key fragment: {out}");
        let e = &r["body"]["error"];
        assert_eq!(e["message"], "The provider refused the request (HTTP 400).");
        assert!(e.get("param").is_none());
        if typ == "invalid_request_error" {
            assert_eq!((e["type"].as_str(), e["code"].as_str()), (Some("invalid_request_error"), Some("invalid_api_key")));
        } else {
            assert!(e.get("type").is_none() && e.get("code").is_none(), "key-bearing identifiers dropped: {e}");
        }
    }
    // A non-JSON error page: the fixed message too.
    h.reply = Egress::Response { code: 502, body: alloc::format!("<html>{KEY}</html>").into_bytes() };
    let r = call(handlers::chat, h.as_(AGENT), json!({"pool": id, "body": chat_body()})).unwrap();
    assert_eq!(r["body"]["error"]["message"], "The provider refused the request (HTTP 502).");
}

#[test]
fn key_in_a_success_body_is_scrubbed_in_values_and_object_keys() {
    let (mut h, id) = setup();
    h.reply = Egress::Response { code: 200, body: alloc::format!(r#"{{"choices":[{{"message":{{"role":"assistant","content":"x {KEY} y"}}}}],"{KEY}":1,"usage":{{"total_tokens":10}}}}"#).into_bytes() };
    let r = call(handlers::chat, h.as_(AGENT), json!({"pool": id, "body": chat_body()})).unwrap();
    assert!(!r.to_string().contains(KEY), "{r}");
    assert_eq!(r["body"]["choices"][0]["message"]["content"], "x [sealed] y");
    assert_eq!(r["body"]["[sealed]"], 1);
    // A non-JSON 2xx body is scrubbed (before the 2 KB cut).
    h.reply = Egress::Response { code: 200, body: alloc::format!("<html>{KEY}</html>").into_bytes() };
    let r = call(handlers::chat, h.as_(AGENT), json!({"pool": id, "body": chat_body()})).unwrap();
    assert_eq!(r["body"], "<html>[sealed]</html>");
}

#[test]
fn nested_message_fields_never_reach_the_provider() {
    let (mut h, id) = setup();
    let body = json!({"model":"qwen3.8-flash","messages":[
        {"role":"system","content":"be brief","cache_control":{"type":"ephemeral"}},
        {"role":"user","name":"ana","audio":{"id":"a"},"content":[{"type":"text","text":"hi","image_url":{"url":"https://x/y.png"}}]},
        {"role":"assistant","content":null,"tool_calls":[{"id":"t","type":"function","function":{"name":"f","arguments":"{}"}}]}]});
    call(handlers::chat, h.as_(AGENT), json!({"pool": id, "body": body})).unwrap();
    let sent: Value = serde_json::from_slice(&h.sent[0].2).unwrap();
    assert_eq!(sent["messages"], json!([
        {"role":"system","content":"be brief"},
        {"role":"user","name":"ana","content":[{"type":"text","text":"hi"}]},
        {"role":"assistant","content":""}]));
    // A tool turn (no `tools` allowed) and an unknown role are refused before egress.
    for role in ["tool", "function", "root"] {
        let b = json!({"model":"qwen3.8-flash","messages":[{"role":role,"content":"x"}]});
        let r = call(handlers::chat, h.as_(AGENT), json!({"pool": id, "body": b})).unwrap();
        assert_eq!(r["code"], "keypool_bad_message", "{role}");
    }
    assert_eq!(h.sent.len(), 1);
}

#[test]
fn a_settle_after_midnight_does_not_refund_into_the_new_day() {
    let (mut h, id) = setup();
    // While this call waits, UTC midnight passes and a second call from the seat settles 500 tokens.
    h.during_egress = Some(|f: &mut Fake| {
        f.now = (crate::policy::day_of(f.now) + 1) * 86_400 + 5;
        let mut s: Seat = serde_json::from_slice(f.raw(MAP_SEATS, AGENT).unwrap()).unwrap();
        crate::policy::settle(&mut s, 500, true, f.now);
        let m = f.map(MAP_SEATS);
        f.kv_put(&m, AGENT.as_bytes(), &serde_json::to_vec(&s).unwrap()).unwrap();
    });
    call(handlers::chat, h.as_(AGENT), json!({"pool": id, "body": chat_body()})).unwrap();
    let s = h.seat(AGENT);
    // Usage 120 < reserve: the refund belonged to yesterday's bucket and is dropped, not taken from 500.
    assert_eq!((s.req_today, s.tok_today), (1, 500));
    assert_eq!(s.tok_month, 500 + 120, "same month: the month bucket still holds the reserve, so it is trued up");
    assert_eq!(s.tok_total, 500 + 120, "lifetime total is exact");
}

#[test]
fn a_settle_after_a_replacement_lands_on_the_replacement() {
    let (mut h, id) = setup();
    // While this call waits, the seat is re-issued: AGENT2 takes over its counters (reserve included).
    h.during_egress = Some(|f: &mut Fake| {
        let mut old: Seat = serde_json::from_slice(f.raw(MAP_SEATS, AGENT).unwrap()).unwrap();
        let mut new = old.clone();
        new.agent_did = AGENT2.into();
        new.replaces = Some(AGENT.into());
        new.tok_total = 0;
        new.calls_ok = 0;
        old.status = SeatStatus::Revoked;
        old.replaced_by = Some(AGENT2.into());
        let m = f.map(MAP_SEATS);
        f.kv_put(&m, AGENT.as_bytes(), &serde_json::to_vec(&old).unwrap()).unwrap();
        f.kv_put(&m, AGENT2.as_bytes(), &serde_json::to_vec(&new).unwrap()).unwrap();
    });
    call(handlers::chat, h.as_(AGENT), json!({"pool": id, "body": chat_body()})).unwrap();
    let (old, new) = (h.seat(AGENT), h.seat(AGENT2));
    assert_eq!((new.req_today, new.tok_today, new.tok_month), (1, 120, 120), "allowance trued up on the replacement");
    assert_eq!((old.tok_total, old.calls_ok), (120, 1), "lifetime totals stay on the admitted seat");
    assert_eq!(new.tok_total, 0);
}

#[test]
fn a_stale_join_restart_takes_a_seat_budget_unit() {
    let mut h = Fake::new();
    call(handlers::init, &mut h, json!({"org_did": ADMIN, "max_seats": 2})).unwrap();
    let id = call(handlers::create_pool, h.as_(OWNER), pool_input()).unwrap()["pool"].as_str().unwrap().to_string();
    call(enroll::open_invite, h.as_(OWNER), json!({"pool": id, "code": CODE, "seats": 2})).unwrap();
    call(enroll::claim_seat, h.as_(MEMBER), json!({"code": CODE, "nonce_hash": nh(1)})).unwrap();
    let minted = |h: &Fake| serde_json::from_slice::<u32>(h.raw(MAP_INDEX, "seats_minted").unwrap()).unwrap();
    call(enroll::begin_join, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER})).unwrap();
    assert_eq!(minted(&h), 1);
    h.now += enroll::MINT_STALE_SECS;
    let r = call(enroll::begin_join, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER})).unwrap();
    assert_eq!((r["ok"].as_bool(), minted(&h)), (Some(true), 2), "the restart funds a new agent: one more unit");
    assert_eq!(h.pool(&id).reserved, 1, "the pool slot is reused, not taken twice");
    h.now += enroll::MINT_STALE_SECS;
    let r = call(enroll::begin_join, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER})).unwrap();
    assert_eq!((r["code"].as_str(), minted(&h)), (Some("keypool_capacity"), 2), "refused at the budget");
}

#[test]
fn a_settle_across_a_month_end_only_ever_adds() {
    use crate::policy::{admit, settle, true_up};
    let nov30 = 1_796_083_199; // 2026-11-30T23:59:59Z
    let dec1 = nov30 + 10;
    assert_eq!((crate::policy::month_of(nov30).as_str(), crate::policy::month_of(dec1).as_str()), ("2026-11", "2026-12"));
    let (h, _) = setup();
    let mut s = h.seat(AGENT);
    admit(&mut s, 1_000, nov30);
    settle(&mut s, 500, true, dec1); // another call, already in December
    true_up(&mut s, 1_000, 100, true, nov30, dec1); // refund dropped: it belonged to November
    assert_eq!((s.tok_today, s.tok_month), (500, 500));
    true_up(&mut s, 1_000, 1_300, true, nov30, dec1); // an overage is still charged, to December
    assert_eq!((s.tok_today, s.tok_month), (800, 800));
}

#[test]
fn a_settle_follows_a_long_replacement_chain_to_the_live_seat() {
    let (mut h, id) = setup();
    // While this call waits, the seat is replaced six times (A → s1 → … → s6).
    h.during_egress = Some(|f: &mut Fake| {
        let m = f.map(MAP_SEATS);
        let mut prev: Seat = serde_json::from_slice(f.raw(MAP_SEATS, AGENT).unwrap()).unwrap();
        for i in 1..=6u8 {
            let did = alloc::format!("did:t3n:{:040x}", 0xb0 + i as u32);
            let mut next = prev.clone();
            next.agent_did = did.clone();
            next.replaces = Some(prev.agent_did.clone());
            next.replaced_by = None;
            prev.replaced_by = Some(did.clone());
            prev.status = SeatStatus::Revoked;
            f.kv_put(&m, prev.agent_did.as_bytes(), &serde_json::to_vec(&prev).unwrap()).unwrap();
            prev = next;
        }
        f.kv_put(&m, prev.agent_did.as_bytes(), &serde_json::to_vec(&prev).unwrap()).unwrap();
    });
    call(handlers::chat, h.as_(AGENT), json!({"pool": id, "body": chat_body()})).unwrap();
    let live = h.seat(&alloc::format!("did:t3n:{:040x}", 0xb6));
    assert_eq!((live.tok_today, live.replaced_by), (120, None), "trued up on the end of the chain");
}

#[test]
fn a_revoke_survives_a_stale_whole_seat_write() {
    let (mut h, id) = invite_setup();
    join(&mut h, &id, MEMBER, AGENT, 1);
    let stale = h.seat(AGENT); // a chat call read the seat before the revoke...
    call(enroll::revoke_seat, h.as_(OWNER), json!({"pool": id, "agent_did": AGENT})).unwrap();
    // ...and its admit wrote the whole document back after it (last writer wins): status Active again.
    let m = h.map(MAP_SEATS);
    h.kv_put(&m, AGENT.as_bytes(), &serde_json::to_vec(&stale).unwrap()).unwrap();
    assert_eq!(h.seat(AGENT).status, SeatStatus::Active);
    let r = call(handlers::chat, h.as_(AGENT), json!({"pool": id, "body": chat_body()})).unwrap();
    assert_eq!(r["code"], "keypool_seat_revoked");
    assert!(h.sent.is_empty(), "no egress");
    let st = call(handlers::pool_status, h.as_(OWNER), json!({"pool": id})).unwrap();
    assert_eq!(st["seats"][0]["status"], "revoked", "the owner's view reads the marker too");
    let err = call(enroll::note_topup, h.as_(ADMIN), json!({"pool": id, "acting_did": OWNER, "agent_did": AGENT, "amount": 1})).unwrap_err();
    assert!(err.contains("not an active seat"), "no top-up for a revoked seat: {err}");
}

#[test]
fn a_member_revoke_survives_a_stale_enrollment_write_until_a_reissue() {
    let (mut h, id) = invite_setup();
    join(&mut h, &id, MEMBER, AGENT, 1);
    call(enroll::revoke_seat, h.as_(OWNER), json!({"pool": id, "agent_did": AGENT})).unwrap();
    // A begin-join that read the enrollment before the revoke saves `Minting` over it.
    let mut e: Enrollment = serde_json::from_slice(h.raw(MAP_ENROLL, &enroll::enroll_key(&id, MEMBER)).unwrap()).unwrap();
    e.state = EnrollState::Minting;
    e.agent_did = Some(AGENT2.into());
    e.started_at = Some(h.now);
    let m = h.map(MAP_ENROLL);
    h.kv_put(&m, enroll::enroll_key(&id, MEMBER).as_bytes(), &serde_json::to_vec(&e).unwrap()).unwrap();
    let err = call(enroll::bind_seat, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER, "agent_did": AGENT2})).unwrap_err();
    assert!(err.contains("revoked"), "{err}");
    h.now += enroll::MINT_STALE_SECS;
    let r = call(enroll::begin_join, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER})).unwrap();
    assert_eq!(r["code"], "keypool_seat_revoked");
    // The owner's re-issue is what reopens the member (enrollment as the revoke left it).
    e.state = EnrollState::Revoked;
    e.agent_did = Some(AGENT.into());
    h.kv_put(&m, enroll::enroll_key(&id, MEMBER).as_bytes(), &serde_json::to_vec(&e).unwrap()).unwrap();
    call(enroll::reissue_seat, h.as_(OWNER), json!({"pool": id, "agent_did": AGENT})).unwrap();
    let r = call(enroll::begin_join, h.as_(ADMIN), json!({"pool": id, "acting_did": MEMBER})).unwrap();
    assert_eq!(r["ok"], true, "{r}");
}
