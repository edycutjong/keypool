import { expect, test } from "@playwright/test";

test("a server with no credentials reports configured:false", async ({ request }) => {
  const res = await request.get("/api/config");
  expect((await res.json()).configured).toBe(false);
});

test("the proxy refuses a call when the server is not configured", async ({ request }) => {
  const res = await request.post("/p/demo/v1/chat/completions", {
    headers: { authorization: "Bearer not-a-seat" },
    data: { model: "m", messages: [{ role: "user", content: "hi" }] },
  });
  expect(res.status()).toBe(503);
});

test("the T3 relay refuses paths outside its allow-list", async ({ request }) => {
  const res = await request.get("/t3/api/not-a-real-route");
  expect(res.status()).toBeGreaterThanOrEqual(400);
});

test("pages cannot be framed and send a content security policy", async ({ request }) => {
  const h = (await request.get("/pool/new")).headers();
  expect(h["x-frame-options"]).toBe("DENY");
  expect(h["content-security-policy"]).toContain("frame-ancestors 'none'");
});
