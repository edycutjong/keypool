import { describe, expect, it } from "vitest";
import { createRouter } from "./index.js";
import { sign, verify } from "./session.js";
import { seatLabel } from "./join.js";
import { summarise, USAGE_FETCHES_PER_MIN, type SeatRow } from "./report.js";
import { AGENT, FakeContract, FakeOrg, MEMBER, OTHER_POOL, OWNER, POOL, SEAT_KEY, cfg, cookieFor, post, type Call } from "./fakes.test-util.js";

const NONCE = "n".repeat(32);

function rig() {
  const log: Call[] = [];
  const contract = new FakeContract(log);
  const org = new FakeOrg(log);
  return { log, contract, org, route: createRouter({ contract, org, cfg }) };
}

describe("session cookie", () => {
  it("round-trips and rejects tampering and expiry", () => {
    const t = sign({ did: MEMBER, owner: [], member: [POOL], exp: 2_000_000_000 }, cfg.sessionSecret);
    expect(verify(t, cfg.sessionSecret, 1_900_000_000)?.member).toEqual([POOL]);
    expect(verify(t, cfg.sessionSecret, 2_000_000_001)).toBeNull();
    expect(verify(t, "y".repeat(40), 1_900_000_000)).toBeNull();
    const [h, , m] = t.split(".");
    const forged = Buffer.from(JSON.stringify({ did: OWNER, owner: [POOL], member: [], exp: 2_000_000_000 })).toString("base64url");
    expect(verify(`${h}.${forged}.${m}`, cfg.sessionSecret, 1_900_000_000)).toBeNull();
  });

  it("POST /api/session takes the DID and role from the redeemed ticket, never the body", async () => {
    const { route, contract } = rig();
    contract.replies["redeem-ticket"] = { ok: true, did: MEMBER, pool: POOL, role: "member" };
    const r = await route(post("/api/session", { nonce: NONCE, did: OWNER, role: "owner" }));
    expect(r.status).toBe(200);
    const cookie = r.headers.get("set-cookie")!;
    expect(cookie).toMatch(/HttpOnly; Secure; SameSite=Lax/);
    const c = verify(cookie.split(";")[0].split("=")[1], cfg.sessionSecret)!;
    expect([c.did, c.member, c.owner]).toEqual([MEMBER, [POOL], []]);
  });

  it("refuses an unknown ticket, a bad nonce and a non-JSON body", async () => {
    const { route, contract } = rig();
    contract.replies["redeem-ticket"] = { ok: false, code: "keypool_ticket_expired" };
    expect((await route(post("/api/session", { nonce: NONCE }))).status).toBe(401);
    expect((await route(post("/api/session", { nonce: "short" }))).status).toBe(400);
    const form = new Request("https://keypool.example/api/session", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `nonce=${NONCE}` });
    expect((await route(form)).status).toBe(415);
  });
});

describe("POST /api/join", () => {
  const joinReplies = (c: FakeContract, extra: Record<string, unknown> = {}) => {
    c.replies["begin-join"] = { ok: true, seat_name: `kp-${POOL}-0`, delete_agents: [], replaces: null, ...extra };
    c.replies["seat-status"] = { ok: true, pool: { upstream_host: "dashscope-intl.aliyuncs.com", models: ["qwen3.8-flash"] } };
  };

  it("runs the join in order and returns the key once, never cached", async () => {
    const { route, contract, log } = rig();
    joinReplies(contract);
    const r = await route(post("/api/join", { pool: POOL, label: "rina@gmail.com" }, { cookie: cookieFor(MEMBER, [], [POOL]) }));
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    const j = await r.json();
    expect(j.api_key).toBe(SEAT_KEY);
    expect(j.base_url).toBe(`https://keypool.example/p/${POOL}/v1`);
    expect(j.member_grants[0]).toMatchObject({ grantee: AGENT, function: "chat", allowed_hosts: ["dashscope-intl.aliyuncs.com"] });
    expect(log.map((c) => c[0])).toEqual(["admin:begin-join", "admin:seat-status", "mint", "admin:record-agent", "topUp", "assignOwner", "addOrgEdge", "admin:bind-seat"]);
    expect(log[2]).toEqual(["mint", `kp-${POOL}-0`, cfg.initialCredits]);
    const bind = log.find((c) => c[0] === "admin:bind-seat")![1] as Record<string, unknown>;
    expect(bind).toMatchObject({ acting_did: MEMBER, agent_did: AGENT, member_label: "r***@gmail.com", key_id: "0123456789abcdef" });
    expect(JSON.stringify(log)).not.toContain("rina@");
  });

  it("deletes a stale agent before minting a new one", async () => {
    const { route, contract, log } = rig();
    joinReplies(contract, { delete_agents: ["did:t3n:" + "b2".repeat(20)] });
    await route(post("/api/join", { pool: POOL }, { cookie: cookieFor(MEMBER, [], [POOL]) }));
    const names = log.map((c) => c[0]);
    expect(names.slice(0, 2)).toEqual(["admin:begin-join", "revoke"]);
    expect(names.indexOf("revoke")).toBeLessThan(names.indexOf("mint"));
  });

  it("a failed stale delete stops the join before any mint", async () => {
    const { route, contract, org, log } = rig();
    joinReplies(contract, { delete_agents: ["did:t3n:" + "b2".repeat(20)] });
    org.revokeError = new Error("T3 unavailable");
    expect((await route(post("/api/join", { pool: POOL }, { cookie: cookieFor(MEMBER, [], [POOL]) }))).status).toBe(500);
    expect(log.some((c) => c[0] === "mint")).toBe(false);
  });

  it("a refused record-agent (revoked meanwhile) deletes the fresh agent", async () => {
    const { route, contract, log } = rig();
    joinReplies(contract);
    contract.replies["record-agent"] = new Error("record-agent: enrollment is not minting");
    expect((await route(post("/api/join", { pool: POOL }, { cookie: cookieFor(MEMBER, [], [POOL]) }))).status).toBe(500);
    expect(log.map((c) => c[0]).slice(-2)).toEqual(["admin:record-agent", "revoke"]);
  });

  it("a refused bind deletes the fresh agent", async () => {
    const { route, contract, log } = rig();
    joinReplies(contract);
    contract.replies["bind-seat"] = new Error("bind-seat: enrollment is not minting this agent");
    expect((await route(post("/api/join", { pool: POOL }, { cookie: cookieFor(MEMBER, [], [POOL]) }))).status).toBe(500);
    expect(log.map((c) => c[0]).slice(-2)).toEqual(["admin:bind-seat", "revoke"]);
  });

  it("passes contract refusals through and mints nothing", async () => {
    const { route, contract, org } = rig();
    contract.replies["begin-join"] = { ok: false, status: 409, code: "keypool_already_joined", message: "already delivered" };
    const r = await route(post("/api/join", { pool: POOL }, { cookie: cookieFor(MEMBER, [], [POOL]) }));
    expect([r.status, (await r.json()).error.code]).toEqual([409, "keypool_already_joined"]);
    expect(org.calls.length).toBe(0);
  });

  it("needs a member session for that pool", async () => {
    const { route, org } = rig();
    expect((await route(post("/api/join", { pool: POOL }))).status).toBe(401);
    expect((await route(post("/api/join", { pool: POOL }, { cookie: cookieFor(MEMBER, [], [OTHER_POOL]) }))).status).toBe(403);
    expect((await route(post("/api/join", { pool: POOL }, { cookie: cookieFor(MEMBER, [POOL], []) }))).status).toBe(403);
    expect(org.calls.length).toBe(0);
  });

  it("seat labels: emails masked, names trimmed", () => {
    expect(seatLabel("rina@gmail.com")).toBe("r***@gmail.com");
    expect(seatLabel("  Budi \u0007 ")).toBe("Budi");
    expect(seatLabel("x".repeat(100)).length).toBe(48);
    expect(Buffer.byteLength(seatLabel("日本語".repeat(30)))).toBeLessThanOrEqual(48);
    expect(seatLabel(42)).toBe("");
    expect(seatLabel("😀ina@x.com")).toBe("😀***@x.com");
    expect(seatLabel("a\ud800b")).toBe("ab");
  });
});

describe("owner actions", () => {
  const seats = { ok: true, seats: [{ agent_did: AGENT, status: "active" }] };
  const owner = () => ({ cookie: cookieFor(OWNER, [POOL], []) });

  it("revoke: revoke-seat FIRST (relayed with acting_did), then deleteAgent", async () => {
    const { route, contract, log } = rig();
    contract.replies["pool-status"] = seats;
    const r = await route(post(`/api/pools/${POOL}/revoke`, { agent_did: AGENT }, owner()));
    expect(r.status).toBe(200);
    expect(log.map((c) => c[0])).toEqual(["admin:pool-status", "admin:revoke-seat", "revoke"]);
    expect(log[1][1]).toEqual({ pool: POOL, acting_did: OWNER, agent_did: AGENT });
  });

  it("a failed T3 delete still leaves the contract seat revoked and asks the owner to repeat", async () => {
    const { route, contract, org, log } = rig();
    contract.replies["pool-status"] = seats;
    org.revokeError = new Error("T3 unavailable");
    const r = await route(post(`/api/pools/${POOL}/revoke`, { agent_did: AGENT }, owner()));
    expect(r.status).toBe(502);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe("keypool_delete_pending");
    expect(log.map((c) => c[0])).toEqual(["admin:pool-status", "admin:revoke-seat", "revoke"]);
    // The repeat goes through once T3 answers (both steps idempotent).
    org.revokeError = null;
    expect((await route(post(`/api/pools/${POOL}/revoke`, { agent_did: AGENT }, owner()))).status).toBe(200);
  });

  it("only an agent-specific 'not found' counts as already deleted", async () => {
    const { route, contract, org } = rig();
    contract.replies["pool-status"] = seats;
    for (const msg of ["contract not found", "route not found", "agent not deleted: permission denied"]) {
      org.revokeError = new Error(msg);
      expect((await route(post(`/api/pools/${POOL}/revoke`, { agent_did: AGENT }, owner()))).status, msg).toBe(502);
    }
    for (const msg of ["agent not found", "unknown agent", `agent ${AGENT} does not exist`]) {
      org.revokeError = new Error(msg);
      expect((await route(post(`/api/pools/${POOL}/revoke`, { agent_did: AGENT }, owner()))).status, msg).toBe(200);
    }
    // A 404 status: a bare "Not Found" is the gone agent; a contract or route 404 is a fault.
    const with404 = (m: string) => Object.assign(new Error(m), { status: 404 });
    org.revokeError = with404("Not Found");
    expect((await route(post(`/api/pools/${POOL}/revoke`, { agent_did: AGENT }, owner()))).status).toBe(200);
    for (const m of ["contract not found", "route not found"]) {
      org.revokeError = with404(m);
      expect((await route(post(`/api/pools/${POOL}/revoke`, { agent_did: AGENT }, owner()))).status, m).toBe(502);
    }
  });

  it("revoke is retry-safe when the agent is already deleted, and refuses a seat outside the pool", async () => {
    const { route, contract, org, log } = rig();
    contract.replies["pool-status"] = seats;
    org.revokeError = new Error("agent not found");
    expect((await route(post(`/api/pools/${POOL}/revoke`, { agent_did: AGENT }, owner()))).status).toBe(200);
    const other = "did:t3n:" + "c3".repeat(20);
    const r = await route(post(`/api/pools/${POOL}/revoke`, { agent_did: other }, owner()));
    expect(r.status).toBe(404);
    expect(log.filter((c) => c[0] === "revoke" && c[1] === other).length).toBe(0);
  });

  it("re-issue: contract first (budget check), then the agent is deleted", async () => {
    const { route, contract, log } = rig();
    contract.replies["pool-status"] = seats;
    await route(post(`/api/pools/${POOL}/reissue`, { agent_did: AGENT }, owner()));
    expect(log.map((c) => c[0])).toEqual(["admin:pool-status", "admin:reissue-seat", "revoke"]);
  });

  it("a refused re-issue deletes nothing (the member's seat keeps working)", async () => {
    const { route, contract, org } = rig();
    contract.replies["pool-status"] = seats;
    contract.replies["reissue-seat"] = { ok: false, status: 503, code: "keypool_capacity", message: "budget" };
    const r = await route(post(`/api/pools/${POOL}/reissue`, { agent_did: AGENT }, owner()));
    expect(r.status).toBe(503);
    expect(org.calls.length).toBe(0);
  });

  it("a member or another owner cannot act on the pool", async () => {
    const { route, log } = rig();
    for (const cookie of [cookieFor(MEMBER, [], [POOL]), cookieFor(OWNER, [OTHER_POOL], [])]) {
      expect((await route(post(`/api/pools/${POOL}/kill`, {}, { cookie }))).status).toBe(403);
    }
    expect(log.length).toBe(0);
  });

  it("invite: a fresh random code per call, in the URL fragment only", async () => {
    const { route, log } = rig();
    const a = await (await route(post(`/api/pools/${POOL}/invite`, { seats: 5 }, owner()))).json();
    const b = await (await route(post(`/api/pools/${POOL}/invite`, {}, owner()))).json();
    expect(a.url).toMatch(new RegExp(`^https://keypool.example/join/${POOL}#[A-Za-z0-9_-]{22}$`));
    expect(a.url).not.toBe(b.url);
    expect(log[0][1]).toMatchObject({ pool: POOL, acting_did: OWNER, seats: 5 });
  });

  it("caps forward only known fields; kill/unkill relay", async () => {
    const { route, log } = rig();
    await route(post(`/api/pools/${POOL}/caps`, { cap_req_day: 50, owner_did: MEMBER, pool: OTHER_POOL }, owner()));
    expect(log[0]).toEqual(["admin:set-caps", { pool: POOL, acting_did: OWNER, cap_req_day: 50 }]);
    await route(post(`/api/pools/${POOL}/kill`, {}, owner()));
    await route(post(`/api/pools/${POOL}/unkill`, {}, owner()));
    expect(log.map((c) => c[0]).slice(1)).toEqual(["admin:kill-pool", "admin:unkill-pool"]);
  });

  it("top-up: refused past the pool's ledger cap, nothing funded", async () => {
    const { route, contract, org } = rig();
    contract.replies["note-topup"] = { ok: false, status: 409, code: "keypool_topup_limit", message: "cap" };
    const r = await route(post(`/api/pools/${POOL}/topup`, { agent_did: AGENT, amount: 20 }, owner()));
    expect([r.status, (await r.json()).error.code]).toEqual([409, "keypool_topup_limit"]);
    expect(org.calls.length).toBe(0);
  });

  it("revoke mid re-mint also deletes the fresh, undelivered agent", async () => {
    const { route, contract, log } = rig();
    const fresh = "did:t3n:" + "d4".repeat(20);
    contract.replies["pool-status"] = seats;
    contract.replies["revoke-seat"] = { ok: true, delete_agents: [fresh] };
    await route(post(`/api/pools/${POOL}/revoke`, { agent_did: AGENT }, owner()));
    expect(log.filter((c) => c[0] === "revoke").map((c) => c[1])).toEqual([AGENT, fresh]);
  });

  it("another owner's cookie can neither read nor revoke", async () => {
    const { route, log } = rig();
    const cookie = cookieFor(OWNER, [OTHER_POOL], []);
    expect((await route(new Request(`https://keypool.example/api/pools/${POOL}`, { headers: { cookie } }))).status).toBe(403);
    expect((await route(post(`/api/pools/${POOL}/revoke`, { agent_did: AGENT }, { cookie }))).status).toBe(403);
    expect(log.length).toBe(0);
  });

  it("top-up: bounded amount, ledger before funding", async () => {
    const { route, contract, log } = rig();
    contract.replies["note-topup"] = { ok: true };
    for (const amount of [0, -1, 1.5, cfg.maxTopUp + 1, "10"]) {
      expect((await route(post(`/api/pools/${POOL}/topup`, { agent_did: AGENT, amount }, owner()))).status).toBe(400);
    }
    const r = await route(post(`/api/pools/${POOL}/topup`, { agent_did: AGENT, amount: 20 }, owner()));
    expect((await r.json()).seq_no).toBe(7);
    expect(log.filter((c) => c[0] === "topUp")).toEqual([["topUp", AGENT, 20]]);
    expect(log.map((c) => c[0])).toEqual(["admin:note-topup", "topUp"]);
  });

  it("GET pool groups the activity log by seat", async () => {
    const { route, contract } = rig();
    contract.replies["pool-status"] = { ok: true, pool: { id: POOL }, seats: [] };
    const r = await route(new Request(`https://keypool.example/api/pools/${POOL}`, { headers: owner() }));
    expect((await r.json()).activity_7d_by_seat).toEqual({ "0": 2, "1": 1 });
  });
});

describe("report + traction", () => {
  const row = (o: Partial<SeatRow>): SeatRow => ({ pool: POOL, idx: 0, agent_did: AGENT, member_did: MEMBER, status: "active", created_at: 0, replaces: null, replaced_by: null, calls_ok: 0, days_active: 0, last_day: null, tok_total: 0, ...o });
  const day = 20_400;

  it("counts members once across re-issued seats and excludes internal DIDs", () => {
    const t = summarise(
      [
        row({ agent_did: "a", calls_ok: 3, days_active: 2, last_day: day, replaced_by: "b", status: "revoked" }),
        row({ agent_did: "b", calls_ok: 1, days_active: 1, last_day: day }),
        row({ agent_did: "c", member_did: "did:m2", calls_ok: 0 }),
        row({ agent_did: "d", member_did: "did:team", calls_ok: 9, days_active: 5, last_day: day }),
        row({ agent_did: "e", member_did: "did:m3", pool: OTHER_POOL, calls_ok: 1, days_active: 1, last_day: day - 10 }),
      ],
      ["did:team"],
      day * 86_400 + 100,
    );
    expect(t).toEqual({ registered: 3, active: 2, repeat: 1, active_7d: 1, calls_ok: 5, pools_with_active_members: 2, internal_excluded: 1 });
  });

  it("GET /api/report: aggregates only, window bounded", async () => {
    const { route, contract } = rig();
    contract.replies["seat-export"] = { ok: true, version: "1.0.0", seats: [row({ calls_ok: 2, days_active: 1, last_day: 1 })] };
    const r = await route(new Request("https://keypool.example/api/report"));
    const j = await r.json();
    expect(j.traction.active).toBe(1);
    expect(j.t3.report_sha256).toHaveLength(64);
    expect(JSON.stringify(j)).not.toContain(MEMBER);
    expect((await route(new Request("https://keypool.example/api/report?from=0&to=99999999999"))).status).toBe(400);
  });
});

describe("report cache", () => {
  it("is per contract port: two routers never share a seat export", async () => {
    const a = rig();
    const b = rig();
    const row = { pool: POOL, idx: 0, agent_did: AGENT, member_did: MEMBER, status: "active", created_at: 0, replaces: null, replaced_by: null, calls_ok: 1, days_active: 1, last_day: 1, tok_total: 0 };
    a.contract.replies["seat-export"] = { ok: true, version: "1", seats: [row] };
    b.contract.replies["seat-export"] = { ok: true, version: "1", seats: [] };
    const ja = await (await a.route(new Request("https://keypool.example/api/report"))).json();
    const jb = await (await b.route(new Request("https://keypool.example/api/report"))).json();
    expect([ja.traction.active, jb.traction.active]).toEqual([1, 0]);
    await a.route(new Request("https://keypool.example/api/report"));
    expect(a.contract.calls.filter((c) => c[0] === "admin:seat-export").length).toBe(1);
  });

  it("concurrent misses share one fetch; custom windows snap to UTC days; uncached T3 fetches are capped per minute", async () => {
    const { route, contract, org } = rig();
    contract.replies["seat-export"] = { ok: true, version: "1", seats: [] };
    const usage = () => org.calls.filter((c) => c[0] === "usageEvidence");
    await Promise.all([1, 2, 3].map(() => route(new Request("https://keypool.example/api/report"))));
    expect(usage().length).toBe(1);
    expect(contract.calls.filter((c) => c[0] === "admin:seat-export").length).toBe(1);
    // Two custom windows inside the same UTC days are one window.
    const D = 86_400_000;
    const base = Math.floor(Date.now() / D) * D - 10 * D;
    await route(new Request(`https://keypool.example/api/report?from=${base + 5}&to=${base + 3 * D - 7}`));
    await route(new Request(`https://keypool.example/api/report?from=${base + 999}&to=${base + 2 * D + 1}`));
    expect(usage().length).toBe(2);
    expect(usage()[1].slice(1)).toEqual([base, base + 3 * D]);
    // Fresh windows past the per-minute budget are answered "busy", not fetched.
    for (let i = 0; i < 10; i++) await route(new Request(`https://keypool.example/api/report?from=${base - (i + 1) * D}&to=${base}`));
    expect(usage().length).toBe(USAGE_FETCHES_PER_MIN);
    const j = await (await route(new Request(`https://keypool.example/api/report?from=${base - 20 * D}&to=${base}`))).json();
    expect(j.t3.error).toMatch(/busy/);
  });
});

describe("router", () => {
  it("refuses a short session secret and survives a malformed cookie", async () => {
    expect(() => createRouter({ contract: new FakeContract(), org: new FakeOrg(), cfg: { ...cfg, sessionSecret: "short" } })).toThrow(/32 bytes/);
    const { route } = rig();
    const r = await route(post("/api/join", { pool: POOL }, { cookie: "kp_session=%E0%A4%A" }));
    expect(r.status).toBe(401);
  });

  it("404s unknown routes and maps contract faults without leaking their text", async () => {
    const { route, contract } = rig();
    expect((await route(new Request("https://keypool.example/v1/chat/completions", { method: "POST" }))).status).toBe(404);
    expect((await route(new Request(`https://keypool.example/p/${POOL}/v1/embeddings`, { method: "POST" }))).status).toBe(404);
    contract.replies["kill-pool"] = new Error("forbidden: caller is not the pool owner");
    const f = await route(post(`/api/pools/${POOL}/kill`, {}, { cookie: cookieFor(OWNER, [POOL], []) }));
    expect(f.status).toBe(403);
    contract.replies["kill-pool"] = new Error("kv put failed: z:abc secret detail");
    const r = await route(post(`/api/pools/${POOL}/kill`, {}, { cookie: cookieFor(OWNER, [POOL], []) }));
    expect(r.status).toBe(500);
    expect(await r.text()).not.toContain("secret detail");
  });
});
