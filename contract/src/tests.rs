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
        pool: pool.into(), agent_did: agent.into(), member_did: MEMBER.into(), idx, status: SeatStatus::Active,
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
    assert_eq!(r["code"], "keypool_key_mismatch");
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
fn provider_rejection_marks_pool_and_scrubs_key() {
    let (mut h, id) = setup();
    h.reply = Egress::Response { code: 401, body: alloc::format!(r#"{{"error":{{"message":"Incorrect API key provided: {KEY}"}}}}"#).into_bytes() };
    let r = call(handlers::chat, h.as_(AGENT), json!({"pool": id, "body": chat_body()})).unwrap();
    assert_eq!(r["upstream_status"], 401);
    assert!(!r.to_string().contains(KEY));
    assert!(r.to_string().contains("[sealed]"));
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
    assert_eq!(exported, ["init", "create-pool", "seal-key", "pool-status", "chat"]);
    for imp in ["signing", "user-profile", "outbox", "http-with-placeholders"] {
        assert!(!wit.contains(&alloc::format!("/{imp}@")), "unexpected import {imp}");
    }
}
