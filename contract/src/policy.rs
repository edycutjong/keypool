//! Pure policy: request normalisation, the admission reserve, UTC day/month buckets, the cap
//! checks before egress and the settle after it. No host calls in this module.

use alloc::format;
use alloc::string::{String, ToString};
use alloc::vec::Vec;
use serde_json::{Map, Value};

use crate::model::{Pool, Seat, SeatStatus, UpstreamState};

pub const MAX_BODY_BYTES: usize = 256 * 1024;
pub const MAX_KEY_BYTES: usize = 512;
/// Upper bounds an owner may set; keep every sum far from u64 overflow.
pub const MAX_TOKENS_LIMIT: u64 = 1_000_000;
pub const MAX_CAP: u64 = 1_000_000_000_000;
/// Params refused outright (dropping them silently would hand a tool-calling client a plain reply).
pub const UNSUPPORTED_PARAMS: [&str; 5] = ["tools", "tool_choice", "functions", "function_call", "response_format"];
/// Request fields forwarded upstream. Anything else (tools, response_format, provider extras such as
/// search or thinking budgets) is dropped: it can raise the owner's cost beyond the `max_tokens` clamp.
pub const FORWARDED_FIELDS: [&str; 10] =
    ["model", "messages", "temperature", "top_p", "stop", "max_tokens", "stream", "presence_penalty", "frequency_penalty", "seed"];
/// Message roles forwarded (text chat; `tool` turns make no sense without `tools`, which are refused).
pub const MESSAGE_ROLES: [&str; 4] = ["system", "developer", "user", "assistant"];
const SECS_PER_DAY: u64 = 86_400;

/// A policy refusal. Returned to the caller as `Ok` JSON (not a WIT `Err`) so the proxy can map
/// it to an OpenAI-shaped error and the activity log records the reason.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Deny {
    pub status: u16,
    pub code: &'static str,
    pub message: String,
    /// Short reason label for `custom.deny` (≤ 128 B).
    pub deny: &'static str,
    pub reset_ms: Option<u64>,
}

impl Deny {
    fn new(status: u16, code: &'static str, deny: &'static str, message: impl Into<String>) -> Self {
        Deny { status, code, message: message.into(), deny, reset_ms: None }
    }
}

/// A request body after normalisation, ready for egress.
#[derive(Debug, Clone, PartialEq)]
pub struct Normalised {
    pub body: Vec<u8>,
    pub model: String,
    pub max_tokens: u64,
    /// Admission reserve: raw body bytes + clamped `max_tokens`. With a byte-level BPE tokenizer
    /// each token covers ≥ 1 byte, so for a text-only body the byte count upper-bounds input tokens.
    pub reserve: u64,
}

/// Validate and normalise an OpenAI chat-completions body against the pool's policy.
pub fn normalise(raw: &[u8], pool: &Pool) -> Result<Normalised, Deny> {
    if raw.len() > MAX_BODY_BYTES {
        return Err(Deny::new(413, "keypool_request_too_large", "body", "request body exceeds 256 KiB"));
    }
    let mut v: Value = serde_json::from_slice(raw)
        .map_err(|_| Deny::new(400, "keypool_bad_json", "body", "request body is not valid JSON"))?;
    let obj: &mut Map<String, Value> = v
        .as_object_mut()
        .ok_or_else(|| Deny::new(400, "keypool_bad_json", "body", "request body must be a JSON object"))?;

    let model = obj
        .get("model")
        .and_then(Value::as_str)
        .ok_or_else(|| Deny::new(400, "keypool_model_missing", "model", "`model` is required"))?
        .to_string();
    if !pool.models.iter().any(|m| *m == model) {
        return Err(Deny::new(400, "keypool_model_not_allowed", "model", format!("model `{model}` is not allowed in this pool")));
    }
    match obj.get("n") {
        None | Some(Value::Null) => {}
        Some(n) if n.as_u64() == Some(1) => {}
        Some(_) => return Err(Deny::new(400, "keypool_n_unsupported", "n", "only n = 1 is supported")),
    }
    for k in UNSUPPORTED_PARAMS {
        if obj.get(k).map(|v| !v.is_null()).unwrap_or(false) {
            return Err(Deny::new(400, "keypool_unsupported_param", "param", format!("`{k}` is not supported (text chat only)")));
        }
    }
    let messages = obj
        .get("messages")
        .and_then(Value::as_array)
        .ok_or_else(|| Deny::new(400, "keypool_messages_missing", "content", "`messages` must be an array"))?;
    if messages.is_empty() {
        return Err(Deny::new(400, "keypool_messages_missing", "content", "`messages` must not be empty"));
    }
    // Rebuilt, not filtered: only role / content / name per message and only {type, text} per part
    // go upstream. A field the allowlist never saw (an `image_url` next to `type: "text"`, a
    // message-level `tool_calls` or `audio`, a cache hint) could bill past the reserve (a2a r03).
    let mut clean = Vec::with_capacity(messages.len());
    for m in messages {
        let role = m.get("role").and_then(Value::as_str);
        let Some(role) = role.filter(|_| m.is_object()) else {
            return Err(Deny::new(400, "keypool_bad_message", "content", "each message needs a string `role`"));
        };
        if !MESSAGE_ROLES.contains(&role) {
            return Err(Deny::new(400, "keypool_bad_message", "content", "message `role` must be system, developer, user or assistant (text chat only)"));
        }
        let Some(content) = text_content(m.get("content")) else {
            return Err(Deny::new(400, "keypool_unsupported_content", "content", "only text message content is supported"));
        };
        let mut out = Map::new();
        out.insert("role".into(), Value::from(role));
        out.insert("content".into(), content);
        if let Some(name) = m.get("name").and_then(Value::as_str).filter(|n| !n.is_empty() && n.len() <= 64) {
            out.insert("name".into(), Value::from(name));
        }
        clean.push(Value::Object(out));
    }

    let requested = [obj.get("max_tokens"), obj.get("max_completion_tokens")]
        .into_iter()
        .flatten()
        .filter_map(Value::as_u64)
        .min();
    let max_tokens = match requested {
        Some(r) if r > 0 => r.min(pool.max_tokens),
        _ => pool.max_tokens,
    };
    obj.retain(|k, _| FORWARDED_FIELDS.contains(&k.as_str()));
    obj.insert("messages".into(), Value::Array(clean));
    obj.insert("max_tokens".into(), Value::from(max_tokens));
    obj.insert("stream".into(), Value::Bool(false));

    let body = serde_json::to_vec(&v).map_err(|_| Deny::new(400, "keypool_bad_json", "body", "cannot re-encode body"))?;
    Ok(Normalised { body, model, max_tokens, reserve: (raw.len() as u64).saturating_add(max_tokens) })
}

/// Text content rebuilt from scratch: a string, or text parts reduced to `{type, text}`. Null or
/// absent content (an assistant turn that only carried tool calls) becomes "". Anything else: None.
fn text_content(c: Option<&Value>) -> Option<Value> {
    match c {
        None | Some(Value::Null) => Some(Value::String(String::new())),
        Some(Value::String(s)) => Some(Value::String(s.clone())),
        Some(Value::Array(parts)) => parts
            .iter()
            .map(|p| match (p.get("type").and_then(Value::as_str), p.get("text").and_then(Value::as_str)) {
                (Some("text"), Some(t)) => Some(serde_json::json!({"type": "text", "text": t})),
                _ => None,
            })
            .collect::<Option<Vec<Value>>>()
            .map(Value::Array),
        _ => None,
    }
}

/// UTC day number (days since 1970-01-01).
pub fn day_of(secs: u64) -> u64 {
    secs / SECS_PER_DAY
}

/// `YYYY-MM` for a UTC timestamp (Hinnant's civil-from-days).
pub fn month_of(secs: u64) -> String {
    let (y, m, _) = civil_from_days(day_of(secs) as i64);
    format!("{y:04}-{m:02}")
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let mp = if m > 2 { m - 3 } else { m + 9 } as u64;
    let doy = (153 * mp + 2) / 5 + d as u64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe as i64 - 719_468
}

/// Milliseconds until the next UTC midnight.
pub fn ms_to_next_day(secs: u64) -> u64 {
    ((day_of(secs) + 1) * SECS_PER_DAY - secs) * 1000
}

/// Milliseconds until the first instant of the next UTC month.
pub fn ms_to_next_month(secs: u64) -> u64 {
    let (y, m, _) = civil_from_days(day_of(secs) as i64);
    let (ny, nm) = if m == 12 { (y + 1, 1) } else { (y, m + 1) };
    let next = days_from_civil(ny, nm, 1) as u64 * SECS_PER_DAY;
    (next - secs) * 1000
}

/// Move a seat's counters into the current day/month buckets.
pub fn roll(seat: &mut Seat, now: u64) {
    let day = day_of(now);
    if seat.day != day {
        seat.day = day;
        seat.req_today = 0;
        seat.tok_today = 0;
    }
    let month = month_of(now);
    if seat.month != month {
        seat.month = month;
        seat.tok_month = 0;
    }
}

/// A seat's contribution to its pool's month total: only seats whose bucket is the current month
/// and that were not replaced (a replacement inherits the counters, so counting both would double).
pub fn month_contribution(seat: &Seat, month: &str) -> u64 {
    if seat.month == month && seat.replaced_by.is_none() {
        seat.tok_month
    } else {
        0
    }
}

/// Checks that need no request body: pool and seat state.
pub fn check_state(pool: &Pool, seat: &Seat, fp_ok: bool) -> Result<(), Deny> {
    if seat.pool != pool.id {
        return Err(Deny::new(403, "keypool_seat_not_in_pool", "seat", "this seat does not belong to the pool"));
    }
    if seat.status != SeatStatus::Active {
        return Err(Deny::new(403, "keypool_seat_revoked", "revoked", "this seat has been revoked by the pool owner"));
    }
    if pool.killed {
        return Err(Deny::new(403, "keypool_pool_paused", "killed", "the pool owner has paused this pool"));
    }
    if !fp_ok || pool.upstream_state == UpstreamState::FpMismatch {
        return Err(Deny::new(503, "keypool_key_changed", "fp", "the sealed key failed its integrity check; the owner must re-seal it"));
    }
    match pool.upstream_state {
        UpstreamState::Unsealed => Err(Deny::new(503, "keypool_no_key", "nokey", "the pool owner has not sealed a key yet")),
        UpstreamState::Rejected => Err(Deny::new(502, "keypool_upstream_rejected", "rejected", "the provider rejected the pool's key; the owner must re-seal it")),
        _ => Ok(()),
    }
}

/// Allowance checks against the admission reserve. `pool_month` is the pool's month total
/// including this seat's (already rolled) counter.
pub fn check_allowance(pool: &Pool, seat: &Seat, reserve: u64, pool_month: u64, now: u64) -> Result<(), Deny> {
    if seat.req_today >= pool.cap_req_day {
        let mut d = Deny::new(429, "keypool_allowance_exhausted", "req_day", "daily request allowance used up");
        d.reset_ms = Some(ms_to_next_day(now));
        return Err(d);
    }
    if seat.tok_today.saturating_add(reserve) > pool.cap_tok_day {
        let mut d = Deny::new(429, "keypool_allowance_exhausted", "tok_day", "daily token allowance used up (or this request's reserve would exceed it)");
        d.reset_ms = Some(ms_to_next_day(now));
        return Err(d);
    }
    if pool_month.saturating_add(reserve) > pool.cap_tok_month {
        let mut d = Deny::new(429, "keypool_pool_cap", "pool_month", "the pool's monthly token cap is reached");
        d.reset_ms = Some(ms_to_next_month(now));
        return Err(d);
    }
    Ok(())
}

/// Tokens to charge for one egress attempt: the provider's `usage.total_tokens` when the reply
/// carries it (never clamped down: the owner is billed the real amount), else the reserve.
pub fn charge(code: Option<u16>, body: &[u8], reserve: u64) -> (u64, bool) {
    let ok = matches!(code, Some(c) if (200..300).contains(&c));
    let usage = code.filter(|c| *c < 500).and_then(|_| {
        serde_json::from_slice::<Value>(body)
            .ok()
            .and_then(|v| v.get("usage").and_then(|u| u.get("total_tokens")).and_then(Value::as_u64))
    });
    match usage {
        Some(t) if ok => (t, true),
        Some(t) => (t, false),
        None => (reserve, false),
    }
}

/// Apply one settled egress attempt to the seat.
pub fn settle(seat: &mut Seat, tokens: u64, success: bool, now: u64) {
    roll(seat, now);
    seat.req_today = seat.req_today.saturating_add(1);
    seat.tok_today = seat.tok_today.saturating_add(tokens);
    seat.tok_month = seat.tok_month.saturating_add(tokens);
    seat.tok_total = seat.tok_total.saturating_add(tokens);
    if success {
        let day = day_of(now);
        seat.calls_ok += 1;
        if seat.last_day != Some(day) {
            seat.days_active += 1;
            seat.last_day = Some(day);
        }
    }
}

/// Admission: charge one request and the full reserve BEFORE egress, so parallel calls from the
/// same seat see each other's in-flight spend when they run their checks.
pub fn admit(seat: &mut Seat, reserve: u64, now: u64) {
    roll(seat, now);
    seat.req_today = seat.req_today.saturating_add(1);
    seat.tok_today = seat.tok_today.saturating_add(reserve);
    seat.tok_month = seat.tok_month.saturating_add(reserve);
    seat.tok_total = seat.tok_total.saturating_add(reserve);
}

/// Replace a reserve with the real charge in one counter. A refund goes back only to the bucket
/// that holds the reserve (`same_bucket`); an overage is always added. So a late settle can
/// over-charge, never under-charge.
fn adjust(v: u64, reserve: u64, tokens: u64, same_bucket: bool) -> u64 {
    if tokens >= reserve {
        v.saturating_add(tokens - reserve)
    } else if same_bucket {
        v.saturating_sub(reserve - tokens)
    } else {
        v
    }
}

/// After egress, the allowance counters: the reserve sits in the day/month buckets of
/// `admitted_at`. If a bucket has rolled since (a call that crossed UTC midnight or a month end),
/// its refund is dropped instead of being taken from the new bucket, where other calls' charges
/// live (a2a r03).
pub fn true_up_periods(seat: &mut Seat, reserve: u64, tokens: u64, admitted_at: u64, now: u64) {
    roll(seat, now);
    let same_day = seat.day == day_of(admitted_at);
    let same_month = seat.month == month_of(admitted_at);
    seat.tok_today = adjust(seat.tok_today, reserve, tokens, same_day);
    seat.tok_month = adjust(seat.tok_month, reserve, tokens, same_month);
}

/// After egress, the lifetime counters of the seat the call was admitted on.
pub fn true_up_totals(seat: &mut Seat, reserve: u64, tokens: u64, success: bool, now: u64) {
    seat.tok_total = adjust(seat.tok_total, reserve, tokens, true);
    if success {
        let day = day_of(now);
        seat.calls_ok = seat.calls_ok.saturating_add(1);
        if seat.last_day != Some(day) {
            seat.days_active = seat.days_active.saturating_add(1);
            seat.last_day = Some(day);
        }
    }
}

/// Both, on one seat (no replacement happened during the call).
pub fn true_up(seat: &mut Seat, reserve: u64, tokens: u64, success: bool, admitted_at: u64, now: u64) {
    true_up_periods(seat, reserve, tokens, admitted_at, now);
    true_up_totals(seat, reserve, tokens, success, now);
}

/// Upstream key shape: non-empty, ≤ 512 bytes, printable ASCII with no whitespace.
pub fn validate_key(key: &str) -> Result<(), &'static str> {
    if key.is_empty() {
        return Err("key is empty");
    }
    if key.len() > MAX_KEY_BYTES {
        return Err("key exceeds 512 bytes");
    }
    if !key.bytes().all(|b| b.is_ascii_graphic()) {
        return Err("key must be printable ASCII without whitespace");
    }
    Ok(())
}

/// First 8 hex chars of sha256(key): shown to the owner so they can recognise the sealed key.
pub fn fingerprint(key: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let h = Sha256::digest(key);
    hex::encode(&h[..4])
}

/// Upstream host: a public DNS name (no scheme, port, path, IP literal or local name). The host
/// also refuses private/loopback/metadata targets; this is the contract's own first line.
pub fn validate_host(host: &str) -> Result<(), &'static str> {
    if host.is_empty() || host.len() > 253 {
        return Err("host length");
    }
    if !host.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'.' || b == b'-') {
        return Err("host must be a lowercase DNS name without scheme, port or path");
    }
    if !host.contains('.') || host.starts_with('.') || host.ends_with('.') || host.contains("..") {
        return Err("host must be a fully qualified DNS name");
    }
    // Any all-numeric or 0x-hex label: IP literals and loopback aliases such as 127.0.0.1.nip.io.
    if host.split('.').any(|l| l.is_empty() || l.bytes().all(|b| b.is_ascii_digit()) || (l.starts_with("0x") && l.len() > 2 && l[2..].bytes().all(|b| b.is_ascii_hexdigit()))) {
        return Err("IP-like labels are not allowed");
    }
    const WILDCARD_DNS: [&str; 6] = ["nip.io", "sslip.io", "xip.io", "localtest.me", "lvh.me", "traefik.me"];
    if WILDCARD_DNS.iter().any(|d| host == *d || host.ends_with(&alloc::format!(".{d}"))) {
        return Err("wildcard-DNS hosts are not allowed");
    }
    let lower_tail = host.rsplit('.').next().unwrap_or("");
    if matches!(lower_tail, "local" | "localhost" | "internal" | "lan") {
        return Err("local hostnames are not allowed");
    }
    Ok(())
}

/// Base path: starts with `/`, no `..`, no query, no trailing slash (we append `/chat/completions`).
pub fn validate_base_path(p: &str) -> Result<(), &'static str> {
    if !p.starts_with('/') || p.ends_with('/') || p.contains("..") || p.contains('?') || p.contains('#') || p.len() > 128 {
        return Err("base_path must look like /v1 (leading slash, no trailing slash, no query)");
    }
    if !p.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'/' | b'-' | b'_' | b'.')) {
        return Err("base_path has invalid characters");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::vec;
    use serde_json::json;

    pub fn pool() -> Pool {
        Pool {
            id: "p1".into(),
            owner_did: "did:t3n:owner".into(),
            name: "class".into(),
            upstream_host: "dashscope-intl.aliyuncs.com".into(),
            base_path: "/compatible-mode/v1".into(),
            models: vec!["qwen3.8-flash".into()],
            max_tokens: 1000,
            cap_tok_month: 2_000_000,
            cap_req_day: 50,
            cap_tok_day: 50_000,
            killed: false,
            fp: Some("deadbeef".into()),
            sealed_at: Some(1),
            upstream_state: UpstreamState::Sealed,
            seats: vec![],
            created_at: 0,
            topped_up: 0,
            reserved: 0,
        }
    }

    fn body(v: Value) -> Vec<u8> {
        serde_json::to_vec(&v).unwrap()
    }

    #[test]
    fn normalise_clamps_and_forces_non_streaming() {
        let raw = body(json!({"model":"qwen3.8-flash","messages":[{"role":"user","content":"hi"}],
            "max_completion_tokens": 5000, "max_tokens": 4000, "stream": true, "stream_options": {"include_usage": true},
            "tools": null, "enable_search": true, "temperature": 0.2}));
        let n = normalise(&raw, &pool()).unwrap();
        let out: Value = serde_json::from_slice(&n.body).unwrap();
        assert_eq!(out["max_tokens"], 1000);
        assert_eq!(out["stream"], false);
        assert!(out.get("max_completion_tokens").is_none());
        assert!(out.get("tools").is_none() && out.get("enable_search").is_none());
        assert!(out.get("stream_options").is_none());
        assert_eq!(n.reserve, raw.len() as u64 + 1000);
        assert_eq!(out["temperature"], 0.2);
    }

    #[test]
    fn normalise_keeps_smaller_request() {
        let raw = body(json!({"model":"qwen3.8-flash","messages":[{"role":"user","content":"hi"}],"max_tokens":200}));
        assert_eq!(normalise(&raw, &pool()).unwrap().max_tokens, 200);
        let raw = body(json!({"model":"qwen3.8-flash","messages":[{"role":"user","content":"hi"}],"max_tokens":0}));
        assert_eq!(normalise(&raw, &pool()).unwrap().max_tokens, 1000);
    }

    #[test]
    fn normalise_refusals() {
        let p = pool();
        let cases = [
            (json!({"model":"gpt-x","messages":[{"role":"user","content":"hi"}]}), "keypool_model_not_allowed"),
            (json!({"messages":[{"role":"user","content":"hi"}]}), "keypool_model_missing"),
            (json!({"model":"qwen3.8-flash","messages":[{"role":"user","content":"hi"}],"n":2}), "keypool_n_unsupported"),
            (json!({"model":"qwen3.8-flash","messages":[{"role":"user","content":"hi"}],"tools":[{"type":"function"}]}), "keypool_unsupported_param"),
            (json!({"model":"qwen3.8-flash","messages":[{"role":"user","content":"hi"}],"response_format":{"type":"json_object"}}), "keypool_unsupported_param"),
            (json!({"model":"qwen3.8-flash","messages":[]}), "keypool_messages_missing"),
            (json!({"model":"qwen3.8-flash","messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":"x"}}]}]}), "keypool_unsupported_content"),
            (json!(["not","object"]), "keypool_bad_json"),
        ];
        for (v, code) in cases {
            assert_eq!(normalise(&body(v), &p).unwrap_err().code, code);
        }
        assert_eq!(normalise(b"{", &p).unwrap_err().code, "keypool_bad_json");
        let big = vec![b' '; MAX_BODY_BYTES + 1];
        assert_eq!(normalise(&big, &p).unwrap_err().status, 413);
    }

    #[test]
    fn text_parts_accepted() {
        let raw = body(json!({"model":"qwen3.8-flash","messages":[
            {"role":"system","content":[{"type":"text","text":"be brief"}]},
            {"role":"assistant","content":null},
            {"role":"user","content":"hi"}]}));
        assert!(normalise(&raw, &pool()).is_ok());
    }

    #[test]
    fn calendar_buckets() {
        // 2026-11-13T00:00:00Z = 1_794_528_000
        let t = 1_794_528_000;
        assert_eq!(month_of(t), "2026-11");
        assert_eq!(month_of(t + 17 * 86_400), "2026-11"); // 11-30
        assert_eq!(month_of(t + 18 * 86_400), "2026-12"); // 12-01
        assert_eq!(month_of(951_782_400), "2000-02"); // 2000-02-29 leap day
        assert_eq!(ms_to_next_day(t + 3600), 23 * 3600 * 1000);
        assert_eq!(ms_to_next_month(t), 18 * 86_400 * 1000);
        // 2026-12-31T00:00:05Z → 2027-01-01T00:00:00Z (year rollover)
        assert_eq!(ms_to_next_month(1_798_675_200 + 5), (86_400 - 5) * 1000);
        assert_eq!(month_of(1_798_675_200 + 86_400), "2027-01");
    }

    #[test]
    fn charge_prefers_usage_else_reserve() {
        let ok = br#"{"usage":{"total_tokens":321}}"#;
        assert_eq!(charge(Some(200), ok, 999), (321, true));
        assert_eq!(charge(Some(200), b"{}", 999), (999, false));
        assert_eq!(charge(Some(500), b"oops", 999), (999, false));
        assert_eq!(charge(None, b"", 999), (999, false));
        assert_eq!(charge(Some(400), ok, 999), (321, false));
        assert_eq!(charge(Some(503), ok, 999), (999, false)); // 5xx: reserve, even with usage
    }

    #[test]
    fn validators() {
        assert!(validate_key("sk-abc123").is_ok());
        assert!(validate_key("sk abc").is_err());
        assert!(validate_key("").is_err());
        assert!(validate_key(&"a".repeat(513)).is_err());
        assert_eq!(fingerprint(b"sk-abc").len(), 8);
        assert!(validate_host("dashscope-intl.aliyuncs.com").is_ok());
        for bad in ["https://x.com", "x.com:443", "x.com/v1", "localhost", "10.0.0.1", "box.local", "X.com", "x..com",
                    "127.0.0.1.nip.io", "0x7f.1", "a.0x7f000001.com", "x.sslip.io", "10.0.0.1.example.com"] {
            assert!(validate_host(bad).is_err(), "{bad}");
        }
        assert!(validate_base_path("/compatible-mode/v1").is_ok());
        for bad in ["v1", "/v1/", "/../x", "/v1?x=1"] {
            assert!(validate_base_path(bad).is_err(), "{bad}");
        }
    }
}
