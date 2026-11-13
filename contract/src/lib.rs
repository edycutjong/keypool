//! Keypool TEE contract (T3 testnet).
//!
//! Holds a pool owner's upstream LLM key in a contract-only KV map, gives each member a seat with
//! its own allowance, and makes the OpenAI-compatible upstream call through the WIT `http` import
//! so the key never leaves the contract. There is no function that returns `kp-keys` contents.
//!
//! Skeleton (wit-bindgen glue, KV plumbing, `generic-input` shape) adapted from the author's own
//! `visor` contract (MIT, github.com/edycutjong/visor); all Keypool logic is new.

#![cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]

extern crate alloc;

pub mod enroll;
pub mod handlers;
pub mod host;
pub mod model;
pub mod policy;

#[cfg(target_arch = "wasm32")]
mod wasm {
    use alloc::string::String;
    use alloc::vec::Vec;

    wit_bindgen::generate!({
        world: "keypool",
        path: "wit",
        generate_all,
    });

    use crate::host::{did_from_bytes, tenant_hex, Egress, Host};
    use exports::keypool::contract::contracts::{GenericInput, Guest};
    use host::interfaces::{http, kv_store, logging};
    use host::tenant::tenant_context;

    struct T3Host;

    impl Host for T3Host {
        fn map(&self, tail: &str) -> String {
            alloc::format!("z:{}:{}", tenant_hex(&tenant_context::tenant_did()), tail)
        }
        fn kv_get(&mut self, map: &str, key: &[u8]) -> Result<Option<Vec<u8>>, String> {
            kv_store::get(map, key)
        }
        fn kv_put(&mut self, map: &str, key: &[u8], value: &[u8]) -> Result<(), String> {
            kv_store::put(map, key, value)
        }
        fn kv_delete(&mut self, map: &str, key: &[u8]) -> Result<bool, String> {
            kv_store::delete(map, key)
        }
        fn caller(&self) -> Option<String> {
            tenant_context::calling_user_did().map(|b| did_from_bytes(&b))
        }
        fn tenant_did(&self) -> String {
            did_from_bytes(&tenant_context::tenant_did())
        }
        fn now_secs(&self) -> u64 {
            tenant_context::cluster_timestamp_secs()
        }
        fn http_post(&mut self, url: &str, headers: Vec<(String, String)>, body: Vec<u8>) -> Egress {
            let req = http::Request { method: http::Verb::Post, url: url.into(), headers: Some(headers), payload: Some(body) };
            match http::call(&req) {
                Ok(r) => Egress::Response { code: r.code, body: r.payload },
                Err(e) => Egress::Failed(e),
            }
        }
        fn log(&mut self, msg: &str) {
            let _ = logging::info(msg);
        }
    }

    fn run(req: GenericInput, f: fn(&mut dyn Host, &[u8]) -> Result<Vec<u8>, String>) -> Result<Vec<u8>, String> {
        let input = req.input.unwrap_or_default();
        f(&mut T3Host, &input)
    }

    struct Component;

    impl Guest for Component {
        fn init(req: GenericInput) -> Result<Vec<u8>, String> {
            run(req, crate::handlers::init)
        }
        fn create_pool(req: GenericInput) -> Result<Vec<u8>, String> {
            run(req, crate::handlers::create_pool)
        }
        fn seal_key(req: GenericInput) -> Result<Vec<u8>, String> {
            run(req, crate::handlers::seal_key)
        }
        fn pool_status(req: GenericInput) -> Result<Vec<u8>, String> {
            run(req, crate::handlers::pool_status)
        }
        fn chat(req: GenericInput) -> Result<Vec<u8>, String> {
            run(req, crate::handlers::chat)
        }
        fn open_invite(req: GenericInput) -> Result<Vec<u8>, String> {
            run(req, crate::enroll::open_invite)
        }
        fn claim_seat(req: GenericInput) -> Result<Vec<u8>, String> {
            run(req, crate::enroll::claim_seat)
        }
        fn owner_ticket(req: GenericInput) -> Result<Vec<u8>, String> {
            run(req, crate::enroll::owner_ticket)
        }
        fn member_ticket(req: GenericInput) -> Result<Vec<u8>, String> {
            run(req, crate::enroll::member_ticket)
        }
        fn redeem_ticket(req: GenericInput) -> Result<Vec<u8>, String> {
            run(req, crate::enroll::redeem_ticket)
        }
        fn begin_join(req: GenericInput) -> Result<Vec<u8>, String> {
            run(req, crate::enroll::begin_join)
        }
        fn record_agent(req: GenericInput) -> Result<Vec<u8>, String> {
            run(req, crate::enroll::record_agent)
        }
        fn bind_seat(req: GenericInput) -> Result<Vec<u8>, String> {
            run(req, crate::enroll::bind_seat)
        }
        fn confirm_delivery(req: GenericInput) -> Result<Vec<u8>, String> {
            run(req, crate::enroll::confirm_delivery)
        }
        fn revoke_seat(req: GenericInput) -> Result<Vec<u8>, String> {
            run(req, crate::enroll::revoke_seat)
        }
        fn reissue_seat(req: GenericInput) -> Result<Vec<u8>, String> {
            run(req, crate::enroll::reissue_seat)
        }
        fn kill_pool(req: GenericInput) -> Result<Vec<u8>, String> {
            run(req, crate::enroll::kill_pool)
        }
        fn unkill_pool(req: GenericInput) -> Result<Vec<u8>, String> {
            run(req, crate::enroll::unkill_pool)
        }
        fn set_caps(req: GenericInput) -> Result<Vec<u8>, String> {
            run(req, crate::enroll::set_caps)
        }
        fn seat_status(req: GenericInput) -> Result<Vec<u8>, String> {
            run(req, crate::enroll::seat_status)
        }
        fn seat_export(req: GenericInput) -> Result<Vec<u8>, String> {
            run(req, crate::enroll::seat_export)
        }
        fn note_topup(req: GenericInput) -> Result<Vec<u8>, String> {
            run(req, crate::enroll::note_topup)
        }
    }

    export!(Component);
}

#[cfg(test)]
mod tests;
