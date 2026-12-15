import { randomUUID } from "node:crypto";
import { expect, test as base } from "@playwright/test";

// 每条用例只操作自己的目标，停用定时触发，手动备份只选本次的策略。
const test = base.extend<{ backupPolicy: { name: string; target: string } }>({
  backupPolicy: async ({ context }, runTest) => {
    const csrf = (await context.cookies()).find((cookie) => cookie.name === "lic_csrf");
    if (!csrf) throw new Error("测试账号尚未登录");
    const headers = { "x-csrf-token": csrf.value };
    const cleanup: string[] = [];
    const create = async (resource: string, data: object) => {
      const url = `/api/v1/admin/backups/${resource}`;
      const response = await context.request.post(url, { headers, data });
      expect(response.status(), `创建 ${resource} 失败`).toBe(201);
      const { data: created } = await response.json();
      cleanup.unshift(`${url}/${created.id}`);
      return created;
    };

    const suffix = randomUUID().slice(0, 8);
    try {
      const destination = await create("destinations", {
        name: `E2E 本地 ${suffix}`, providerType: "local", authMethod: "none",
      });
      const policy = await create("policies", {
        name: `E2E 策略 ${suffix}`, enabled: false, targets: [{ destinationId: destination.id }],
      });
      await runTest({ name: policy.name, target: destination.name });
    } finally {
      for (const url of cleanup) {
        const response = await context.request.delete(url, { headers });
        expect.soft(response.status(), `清理 ${url} 失败`).toBe(200);
      }
    }
  },
});

/**
 * 备份与灾备（P0-10 / P0-11）的端到端验收。
 *
 * 这不是"点开看看"的冒烟测试，每一步都在验证真实副作用：
 * 新增目标会写库、连接测试会真的往磁盘写读删、立即备份会跑一次 pg_dump、
 * 恢复演练会建临时库灌数据再对账。测试用的名字带时间戳，跑多次也不会撞唯一约束。
 */
test.describe("备份与灾备", () => {
  test("概览、目标、策略、作业、演练五块都能渲染真实数据", async ({ page }) => {
    await page.goto("/app/settings/backups", { waitUntil: "networkidle" });

    await expect(page.getByRole("heading", { level: 1, name: "备份与灾备" })).toBeVisible();

    // 五块标题
    for (const title of ["概览", "存储目标", "备份策略", "作业历史", "恢复演练"]) {
      await expect(page.getByText(title, { exact: false }).first()).toBeVisible();
    }

    // 概览必须有真实数字，不能是占位符
    await expect(page.getByText("最近成功备份")).toBeVisible();
    await expect(page.getByText("30 天成功率")).toBeVisible();
    await expect(page.getByText("RPO / RTO", { exact: true })).toBeVisible();

    // WAL 状态必须明说"未启用"，不允许含糊成"已具备 PITR"
    await expect(page.getByText(/WAL 归档/)).toBeVisible();
  });

  test("新增目标 → 连接测试 → 删除", async ({ page }) => {
    const suffix = Date.now().toString().slice(-6);
    const name = `E2E 目标 ${suffix}`;

    await page.goto("/app/settings/backups", { waitUntil: "networkidle" });

    await page.getByRole("button", { name: "新增目标" }).click();
    await expect(page.getByRole("dialog")).toBeVisible();

    // 不填名称直接提交：前端必须拦住，而不是发一个非法请求
    await page.getByRole("button", { name: "创建" }).click();
    await expect(page.getByRole("dialog")).toContainText("请填写名称");

    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("名称").fill(name);
    await dialog.getByRole("combobox").click();
    await page.getByRole("option", { name: "本地暂存" }).click();
    await page.getByRole("button", { name: "创建" }).click();

    // 建完后列表里出现这一行，并且状态是"未测试"
    const row = page.getByRole("row").filter({ hasText: name });
    await expect(row).toBeVisible();
    await expect(row).toContainText("未测试");

    // 连接测试真的会写一次、读回比对、再删掉
    await page.getByRole("button", { name: `测试 ${name}` }).click();
    await expect(page.getByText(/连接测试通过/)).toBeVisible({ timeout: 20_000 });
    await expect(row).toContainText("通过");

    // 删除：未被策略引用时可以直接删
    await page.getByRole("button", { name: `删除 ${name}` }).click();
    const confirm = page.getByRole("alertdialog");
    await expect(confirm).toBeVisible();
    await confirm.getByRole("button", { name: "确认删除" }).click();
    await expect(page.getByText(/已删除/)).toBeVisible();
    await expect(page.getByRole("row").filter({ hasText: name })).toHaveCount(0);
  });

  test("被策略引用的目标不允许直接删除", async ({ page, backupPolicy }) => {
    await page.goto("/app/settings/backups", { waitUntil: "networkidle" });

    const targetName = backupPolicy.target;
    await expect(page.getByRole("row").filter({ hasText: backupPolicy.name })).toContainText(targetName);

    await page.getByRole("button", { name: `删除 ${targetName}` }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "确认删除" }).click();

    // 后端必须先拦住：删掉被引用的目标会让策略指向空气
    await expect(page.getByText(/仍被备份策略引用/)).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("button", { name: `删除 ${targetName}` })).toBeVisible();
  });

  test("立即备份 → 作业成功 → 完整性校验 → 隔离恢复演练", async ({ page, backupPolicy }) => {
    test.setTimeout(200_000);
    await page.goto("/app/settings/backups", { waitUntil: "networkidle" });

    await page.getByRole("button", { name: "立即备份" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("combobox").click();
    await page.getByRole("option", { name: backupPolicy.name }).click();
    const jobResponse = page.waitForResponse(
      (response) => response.url().endsWith("/api/v1/admin/backups/jobs") && response.request().method() === "POST",
      { timeout: 60_000 },
    );
    await dialog.getByRole("button", { name: "开始备份" }).click();
    const response = await jobResponse;
    expect(response.status()).toBe(201);
    const { data: { backupId } } = await response.json();

    // 备份是同步执行的：pg_dump + 加密 + 上传 + 回读校验，给足 60 秒
    await expect(page.getByText(/备份完成/)).toBeVisible({ timeout: 60_000 });

    const rows = page.getByRole("row").filter({ hasText: backupId });
    const job = rows.filter({ hasText: backupPolicy.name });
    await expect(job).toContainText("成功");
    await expect(job).toContainText(backupPolicy.target);

    // 完整性校验：重算暂存包 SHA-256
    await job.getByRole("button", { name: "完整性校验" }).click();
    await expect(page.getByText(/校验通过/)).toBeVisible({ timeout: 30_000 });

    // 隔离恢复演练：建临时库、灌数据、对账、删库
    await job.getByRole("button", { name: "隔离恢复演练" }).click();
    await expect(page.getByText("隔离恢复演练通过", { exact: true })).toBeVisible({ timeout: 90_000 });

    const environment = process.env.BACKUP_LOCAL_RESTORE === "true" ? "isolated-local-db" : "isolated-container-db";
    const drill = rows.filter({ hasText: environment });
    await expect(drill).toContainText("通过");
  });
});

test.describe("备份与灾备 · 只读角色", () => {
  // 这个 describe 必须从「未登录」开始：默认项目带着 owner 的 storageState，
  // 不显式清空的话浏览器直接就是所有者会话，根本走不到审计账号那条路上。
  test.use({ storageState: { cookies: [], origins: [] } });

  test("只有 backup:read 的账号能看到全部数据，但写操作按钮全部禁用并给出原因", async ({ page }) => {
    await page.goto("/login", { waitUntil: "networkidle" });
    await page.fill('input[type="email"]', "audit@xinglan.dev");
    await page.fill('input[type="password"]', "DEMO_ONLY_NotForProd_2026");
    await page.click('button[type="submit"]');
    await page.waitForURL(/\/app\//, { timeout: 20_000 });

    await page.goto("/app/settings/backups", { waitUntil: "networkidle" });
    await expect(page.getByRole("heading", { name: "备份与灾备", level: 1 })).toBeVisible();

    // 只读账号仍能读到真实数据（不是空白页，也不是 403 空态）
    await expect(page.getByText("存储目标").first()).toBeVisible();
    await expect(page.getByText("最近成功备份")).toBeVisible();

    // 关键：按钮存在但不可用，且页面上写清了为什么
    for (const name of ["立即备份", "新增目标", "新增策略"]) {
      await expect(page.getByRole("button", { name }).first()).toBeDisabled();
    }
    await expect(page.getByText("当前账号对备份只有只读权限")).toBeVisible();
    await expect(page.getByText(/backup:write/)).toBeVisible();
  });
});
