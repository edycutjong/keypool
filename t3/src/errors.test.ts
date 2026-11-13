import { describe, expect, it } from "vitest";
import { mapDeny, mapInvokeError } from "./errors.js";

describe("error mapping", () => {
  it("maps a cap refusal to 429 with retry-after", () => {
    const e = mapDeny({ ok: false, status: 429, code: "keypool_allowance_exhausted", message: "daily", reset_ms: 1500 });
    expect(e.status).toBe(429);
    expect(e.headers["retry-after"]).toBe("2");
    expect(e.body.error).toEqual({ message: "daily", type: "rate_limit_error", code: "keypool_allowance_exhausted" });
  });

  it("maps T3 invoke failures", () => {
    expect(mapInvokeError(401, "unauthorized").body.error.code).toBe("keypool_seat_revoked");
    expect(mapInvokeError(400, "insufficient credit balance").status).toBe(402);
    expect(mapInvokeError(403, "host/http.egress_denied").body.error.code).toBe("keypool_delegation_missing");
    expect(mapInvokeError(undefined, "fetch failed").status).toBe(502);
    expect(mapInvokeError(undefined, "aborted", true).body.error.code).toBe("keypool_upstream_timeout");
    expect(mapInvokeError(503, "contended").headers["retry-after"]).toBe("1");
    expect(mapInvokeError(400, "balance query ok").status).toBe(502); // no loose match on "balance"
  });
});
