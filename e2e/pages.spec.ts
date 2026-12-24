import { expect, test } from "@playwright/test";

test("the landing page loads with its headline and no script errors", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("/");
  await expect(page.locator("h1")).toContainText("group chat");
  expect(errors).toEqual([]);
});

test("the judge page opens with no session and links the repo", async ({ request }) => {
  const res = await request.get("/judge");
  expect(res.status()).toBe(200);
  const html = await res.text();
  expect(html).toContain("For judges");
  expect(html).toContain("each member signs in by email");
  expect(html).toContain("https://github.com/edycutjong/keypool");
});

test("the traction page says so when no usage evidence exists", async ({ page }) => {
  await page.goto("/traction");
  await expect(page.locator("h1")).toContainText("Traction");
  await expect(page.getByText(/not measured|sha256/i).first()).toBeVisible();
});

for (const path of ["/", "/traction", "/judge", "/pool/new", "/signin"]) {
  test(`no sideways scrolling on ${path}`, async ({ page }) => {
    await page.goto(path);
    const extra = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(extra).toBeLessThanOrEqual(1);
  });
}
