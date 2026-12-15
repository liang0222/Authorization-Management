import { describe, expect, it } from "vitest";
import { ALLOW_DEMO_SEED, coreSeedConfig, DEMO_PASSWORD, isProductionSeedContext, seedGuardDecision } from "@/lib/seed-guard";

/**
 * seed 生产护栏（阶段 2）。
 *
 * 为什么值得单测：`prisma/seed.ts` 的第一件事是 TRUNCATE 30 张表。
 * 这个判定写错的代价不是「多灌一次数据」，而是「把库清空」。
 * 阶段 0 就真实误伤过一次现网库（3100 变 503），所以四种组合都要钉住。
 */
describe("seed 生产护栏", () => {
  it("开发环境：直接放行，不提示", () => {
    const decision = seedGuardDecision({ NODE_ENV: "development", DEPLOYMENT_ENV: "development" });
    expect(decision.allowed).toBe(true);
    expect(decision.productionLike).toBe(false);
    expect(decision.overridden).toBe(false);
    expect(decision.warning).toBeUndefined();
  });

  it("完全没有设置任何变量：当作开发，放行", () => {
    const decision = seedGuardDecision({});
    expect(decision.allowed).toBe(true);
    expect(decision.productionLike).toBe(false);
  });

  it("沙箱使用生产构建时也默认禁止演示种子", () => {
    const decision = seedGuardDecision({ NODE_ENV: "production", DEPLOYMENT_ENV: "sandbox" });
    // 说明：沙箱跑的是生产构建（npm start 必然是 NODE_ENV=production），
    // 所以 NODE_ENV 这一侧会命中生产身份——沙箱必须显式带 ALLOW_DEMO_SEED=true 才能 seed。
    expect(decision.productionLike).toBe(true);
    expect(decision.allowed).toBe(false);
  });

  it("NODE_ENV=production：拒绝，且给出原因", () => {
    const decision = seedGuardDecision({ NODE_ENV: "production", DEPLOYMENT_ENV: "development" });
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain("拒绝执行 seed");
    expect(decision.reason).toContain("TRUNCATE");
    expect(decision.reason).toContain(ALLOW_DEMO_SEED);
  });

  it("DEPLOYMENT_ENV=production（NODE_ENV 未设）：同样拒绝", () => {
    const decision = seedGuardDecision({ DEPLOYMENT_ENV: "production" });
    expect(decision.allowed).toBe(false);
    expect(decision.productionLike).toBe(true);
  });

  it("生产 + ALLOW_DEMO_SEED=true：放行，但必须有醒目警告", () => {
    const decision = seedGuardDecision({
      NODE_ENV: "production",
      DEPLOYMENT_ENV: "production",
      [ALLOW_DEMO_SEED]: "true",
    });
    expect(decision.allowed).toBe(true);
    expect(decision.overridden).toBe(true);
    expect(decision.warning).toContain("正在以生产身份执行演示种子数据");
    expect(decision.warning).toContain("⚠️");
  });

  it("只认精确的 true：1 / TRUE / yes 都不算豁免", () => {
    for (const value of ["1", "TRUE", "yes", "on", "True"]) {
      const decision = seedGuardDecision({ NODE_ENV: "production", [ALLOW_DEMO_SEED]: value });
      expect(decision.allowed, `ALLOW_DEMO_SEED=${value} 不该放行`).toBe(false);
      expect(decision.overridden).toBe(false);
    }
  });

  it("isProductionSeedContext：两个变量取或", () => {
    expect(isProductionSeedContext({ NODE_ENV: "production" })).toBe(true);
    expect(isProductionSeedContext({ DEPLOYMENT_ENV: "production" })).toBe(true);
    expect(isProductionSeedContext({ NODE_ENV: "development", DEPLOYMENT_ENV: "sandbox" })).toBe(false);
  });
});

describe("空库首启与开发库重置", () => {
  const database = "postgresql://localhost:55432/licensing_test";
  const core = {
    NODE_ENV: "production",
    SEED_MODE: "core",
    LICENSE_DB_URL: database,
    SIGNING_KEY_DIR: ".keys-prod",
    SEED_CORE_ADMIN_PASSWORD: "TestOnly1234",
  };

  it("生产 core 首启可直接执行，忽略演示开关", () => {
    expect(seedGuardDecision(core)).toEqual({ allowed: true, productionLike: true, overridden: false });
    expect(seedGuardDecision({ ...core, ALLOW_DEMO_SEED: "true" })).toEqual(seedGuardDecision(core));
    expect(coreSeedConfig(core).orgSlug).toBe("ziming");
    expect(coreSeedConfig({ ...core, SEED_CORE_ADMIN_EMAIL: " Admin@Example.com " }).email).toBe("admin@example.com");
  });

  it("连接串不完整时首启与重置均拒绝执行", () => {
    for (const LICENSE_DB_URL of [undefined, "", "localhost", "http://localhost/db", "postgresql://localhost/"]) {
      expect(seedGuardDecision({ ...core, LICENSE_DB_URL }).allowed).toBe(false);
      expect(seedGuardDecision({ LICENSE_DB_URL }, true).allowed).toBe(false);
    }
  });

  it("生产与 core 在调用 Prisma reset 前拒绝重置，演示豁免只适用于 seed", () => {
    expect(seedGuardDecision({ LICENSE_DB_URL: database }, true).allowed).toBe(true);
    expect(seedGuardDecision({ ...core, NODE_ENV: "test" }, true).allowed).toBe(false);
    for (const identity of [{ NODE_ENV: "production" }, { DEPLOYMENT_ENV: "production" }]) {
      const env = { LICENSE_DB_URL: database, ALLOW_DEMO_SEED: "true", ...identity };
      expect(seedGuardDecision(env, true).allowed).toBe(false);
    }
  });

  it("模式拼错或只提供管理员密码时，禁止落入全量演示种子", () => {
    for (const SEED_MODE of ["", "Core", "crore"]) {
      expect(seedGuardDecision({ SEED_MODE, ALLOW_DEMO_SEED: "true" }).allowed).toBe(false);
    }
    expect(seedGuardDecision({ SEED_CORE_ADMIN_PASSWORD: core.SEED_CORE_ADMIN_PASSWORD }).allowed).toBe(false);
  });

  it.each([
    ["SEED_CORE_ADMIN_PASSWORD", ""],
    ["SEED_CORE_ADMIN_PASSWORD", "weak"],
    ["SEED_CORE_ADMIN_PASSWORD", DEMO_PASSWORD],
    ["SEED_CORE_ADMIN_EMAIL", "bad-email"],
    ["SEED_CORE_ADMIN_EMAIL", "OWNER@example.invalid"],
    ["SEED_CORE_ADMIN_EMAIL", "admin@XINGLAN.DEV"],
    ["SEED_CORE_ADMIN_NAME", "林可"],
    ["SEED_CORE_ORG_NAME", "x".repeat(161)],
    ["SEED_CORE_ORG_SLUG", "含空格 foo"],
    ["SIGNING_KEY_DIR", ""],
    ["SIGNING_KEY_DIR", "./.keys/"],
  ])("首启配置无效时指明 %s", (field, value) => {
    expect(() => coreSeedConfig({ ...core, [field]: value })).toThrow(field);
  });
});
