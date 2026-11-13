//! The host boundary. Every contract function is written against [`Host`], so the whole state
//! machine runs in native unit tests against an in-memory fake, and in the TEE against the real
//! WIT imports (`wasm.rs`).

use alloc::string::String;
use alloc::vec::Vec;

/// Outcome of one egress attempt as the contract sees it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Egress {
    /// The upstream answered (any status code).
    Response { code: u16, body: Vec<u8> },
    /// The host refused or failed the call (egress denied, timeout, DNS, size cap...).
    Failed(String),
}

pub trait Host {
    /// Full map name for a tenant map tail: `z:<tenant 40-hex>:<tail>`.
    fn map(&self, tail: &str) -> String;
    fn kv_get(&mut self, map: &str, key: &[u8]) -> Result<Option<Vec<u8>>, String>;
    fn kv_put(&mut self, map: &str, key: &[u8], value: &[u8]) -> Result<(), String>;
    fn kv_delete(&mut self, map: &str, key: &[u8]) -> Result<bool, String>;
    /// The host-stamped caller DID, normalised to `did:t3n:<40 hex>`.
    fn caller(&self) -> Option<String>;
    /// The DID of the tenant that owns this contract, normalised the same way.
    fn tenant_did(&self) -> String;
    /// Cluster timestamp, seconds since the Unix epoch.
    fn now_secs(&self) -> u64;
    fn http_post(&mut self, url: &str, headers: Vec<(String, String)>, body: Vec<u8>) -> Egress;
    fn log(&mut self, msg: &str);
}

/// Normalise the bytes the host returns for a DID into `did:t3n:<40 hex>`.
/// Accepts the UTF-8 DID string, a bare 40-hex string, or 20 raw bytes; anything else is kept
/// verbatim (lossy UTF-8) so it can never collide with a well-formed DID.
pub fn did_from_bytes(bytes: &[u8]) -> String {
    if bytes.len() == 20 && core::str::from_utf8(bytes).map(|s| !is_hex40(s)).unwrap_or(true) {
        return alloc::format!("did:t3n:{}", hex::encode(bytes));
    }
    let s = String::from_utf8_lossy(bytes);
    let s = s.trim();
    if let Some(rest) = s.strip_prefix("did:t3n:") {
        return alloc::format!("did:t3n:{}", rest.to_ascii_lowercase());
    }
    if is_hex40(s) {
        return alloc::format!("did:t3n:{}", s.to_ascii_lowercase());
    }
    String::from(s)
}

/// The 40-hex tenant id used in `z:<tid>:` map names.
pub fn tenant_hex(bytes: &[u8]) -> String {
    let did = did_from_bytes(bytes);
    match did.strip_prefix("did:t3n:") {
        Some(h) => String::from(h),
        None => hex::encode(bytes),
    }
}

fn is_hex40(s: &str) -> bool {
    s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn did_forms_normalise() {
        let raw = [0xabu8; 20];
        let want = alloc::format!("did:t3n:{}", "ab".repeat(20));
        assert_eq!(did_from_bytes(&raw), want);
        assert_eq!(did_from_bytes("AB".repeat(20).as_bytes()), want);
        assert_eq!(did_from_bytes(alloc::format!("did:t3n:{}", "AB".repeat(20)).as_bytes()), want);
        assert_eq!(tenant_hex(&raw), "ab".repeat(20));
    }

    #[test]
    fn odd_did_kept_verbatim() {
        assert_eq!(did_from_bytes(b"did:key:z6Mk"), "did:key:z6Mk");
    }
}
