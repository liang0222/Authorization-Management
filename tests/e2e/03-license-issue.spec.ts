import { expect, test } from "@playwright/test";
import type { Lookups } from "../../src/lib/types";

/**
 * 授权签发闭环：抽屉表单 → 真实 POST /api/v1/admin/licenses → 一次性展示兑换码
 * → 用兑换码后四位在列表里检索到这条新授权。全程不 mock。
 */
test.describe("签发授权", () => {
  test("从列表页签发一份授权，并能按兑换码检索到", async ({ page }) => {
    await page.goto("/app/licenses");
    await page.getByRole("button", { name: "签发授权" }).first().click();

    const drawer = page.getByRole("dialog");
    await expect(drawer.getByText("签发授权")).toBeVisible();

    // 选择产品（Radix Select）
    await drawer.locator("#product").click();
    await page.getByRole("option", { name: "FluxPanel 桌面版" }).click();

    // 选择客户
    await drawer.locator("#customer").click();
    await page.getByRole("option").first().click();

    await drawer.getByRole("button", { name: "签发并生成兑换码" }).click();

    // 成功后面板切换为一次性兑换码展示
    await expect(drawer.getByText("授权已签发")).toBeVisible({ timeout: 20_000 });
    const keyText = await drawer.getByText(/^[0-9A-HJKMNP-TV-Z]{6}(-[0-9A-HJKMNP-TV-Z]{6}){4}$/).first().innerText();
    expect(keyText).toHaveLength(34);

    const last4 = keyText.slice(-4);
    // 结果态只有「继续签发 / 查看授权详情」，用 Escape 收起抽屉（Drawer 的标准关闭手势）
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();

    // 列表搜索：兑换码后四位命中刚签发的授权
    const search = page.getByPlaceholder(/搜索/).first();
    await search.fill(last4);
    await search.press("Enter");
    await expect(page).toHaveURL(new RegExp(`q=${last4}`));
    await expect(page.getByText(new RegExp(last4)).first()).toBeVisible();
  });

  test("表单校验：未选产品与客户时提交按钮不可用", async ({ page }) => {
    await page.goto("/app/licenses");
    await page.getByRole("button", { name: "签发授权" }).first().click();
    const drawer = page.getByRole("dialog");
    await expect(drawer.getByRole("button", { name: "签发并生成兑换码" })).toBeDisabled();
    await page.keyboard.press("Escape");
  });
});

for (const trigger of ["action", "issue"] as const) {
  test(`通过 ${trigger} 链接预选客户、产品与套餐，关闭后保留筛选`, async ({ page, request }) => {
    const response = await request.get("/api/v1/admin/lookups");
    expect(response.ok()).toBe(true);
    const lookups = (await response.json()).data as Lookups;
    const plan = lookups.plans.find((item) => lookups.products.some((product) => product.id === item.productId && product.status === "active"));
    const customer = lookups.customers[0];
    if (!plan || !customer) throw new Error("回归用例需要种子客户与套餐");
    const product = lookups.products.find((item) => item.id === plan.productId)!;
    const query = new URLSearchParams({
      productId: product.id, customerId: customer.id, planId: plan.id,
      [trigger]: trigger === "action" ? "issue" : "1",
    });
    await page.goto(`/app/licenses?${query}`);
    const drawer = page.getByRole("dialog");
    await expect(drawer.locator("#product")).toContainText(product.name);
    await expect(drawer.locator("#customer")).toContainText(customer.name);
    await expect(drawer.locator("#plan")).toContainText(plan.name);
    await expect(drawer.locator("#max-devices")).toHaveValue(String(plan.maxDevices));
    await expect(drawer.getByRole("switch", { name: "解绑是否返还激活次数" })).toBeChecked({ checked: plan.refundActivationOnRelease });

    await drawer.locator("#max-devices").fill("9");
    await drawer.locator("#customer").click();
    await page.getByRole("option").first().click();
    await expect(drawer.locator("#max-devices")).toHaveValue("9");
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
    const remaining = new URL(page.url()).searchParams;
    expect(remaining.get("customerId")).toBe(customer.id);
    expect(remaining.get("planId")).toBe(plan.id);
    expect(remaining.has("action")).toBe(false);
    expect(remaining.has("issue")).toBe(false);

    await page.getByRole("button", { name: "签发授权", exact: true }).first().click();
    await expect(drawer.locator("#max-devices")).toHaveValue(String(plan.maxDevices));
  });
}

test("切换产品或清除套餐后不会沿用上一套餐的授权限制", async ({ page, request }) => {
  const response = await request.get("/api/v1/admin/lookups");
  expect(response.ok()).toBe(true);
  const lookups = (await response.json()).data as Lookups;
  const plan = lookups.plans.find(
    (item) =>
      lookups.products.some((product) => product.id === item.productId && product.status === "active") &&
      (item.maxDevices !== 1 || item.maxActivationCount !== null || item.maxSubjects !== null ||
        item.offlineAllowed || item.duration.unit !== "day" || item.duration.value !== 30),
  );
  const customer = lookups.customers[0];
  const product = lookups.products.find((item) => item.id === plan?.productId);
  const otherProduct = lookups.products.find((item) => item.status === "active" && item.id !== product?.id);
  test.skip(!plan || !customer || !product || !otherProduct, "回归用例需要两个产品、客户和非默认套餐");
  if (!plan || !customer || !product || !otherProduct) return;

  const query = new URLSearchParams({
    productId: product.id,
    customerId: customer.id,
    planId: plan.id,
    issue: "1",
  });
  await page.goto(`/app/licenses?${query}`);
  const drawer = page.getByRole("dialog");
  await expect(drawer.locator("#plan")).toContainText(plan.name);

  const expectUnplannedDefaults = async () => {
    await expect(drawer.locator("#plan")).toContainText("不基于套餐");
    await expect(drawer.locator("#max-devices")).toHaveValue("1");
    await expect(drawer.locator("#max-activations")).toHaveValue("");
    await expect(drawer.locator("#max-subjects")).toHaveValue("");
    await expect(drawer.locator("#activation-deadline")).toHaveValue("");
    await expect(drawer.locator("#start-policy")).toContainText("首次激活起算");
    await expect(drawer.getByRole("switch", { name: "允许离线授权" })).not.toBeChecked();
    await expect(drawer.getByRole("switch", { name: "解绑是否返还激活次数" })).not.toBeChecked();
  };

  await drawer.locator("#product").click();
  await page.getByRole("option", { name: otherProduct.name, exact: true }).click();
  await expectUnplannedDefaults();

  await drawer.locator("#product").click();
  await page.getByRole("option", { name: product.name, exact: true }).click();
  await drawer.locator("#plan").click();
  await page.getByRole("option", { name: `${plan.name} · ${plan.code}` }).click();
  await expect(drawer.locator("#max-devices")).toHaveValue(String(plan.maxDevices));

  await drawer.locator("#plan").click();
  await page.getByRole("option", { name: "不基于套餐（自定义）" }).click();
  await expectUnplannedDefaults();
});
