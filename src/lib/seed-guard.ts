import { resolve } from "node:path";
import { z } from "zod";
import { passwordPolicyIssues } from "./auth/password";
import { DEMO_DISPLAY_NAMES, DEMO_EMAIL_DOMAIN } from "./demo-accounts";

/** 显式豁免开关的变量名。 */
export const ALLOW_DEMO_SEED = "ALLOW_DEMO_SEED";
export const DEMO_PASSWORD = "DEMO_ONLY_NotForProd_2026";

export type SeedGuardEnv = {
  NODE_ENV?: string | undefined;
  DEPLOYMENT_ENV?: string | undefined;
  ALLOW_DEMO_SEED?: string | undefined;
  SEED_MODE?: string;
  LICENSE_DB_URL?: string;
  SIGNING_KEY_DIR?: string;
  SEED_CORE_ADMIN_EMAIL?: string;
  SEED_CORE_ADMIN_PASSWORD?: string;
  SEED_CORE_ADMIN_NAME?: string;
  SEED_CORE_ORG_NAME?: string;
  SEED_CORE_ORG_SLUG?: string;
};

export type SeedGuardDecision = {
  /** 是否允许继续执行 seed。 */
  allowed: boolean;
  /** 生产身份：`NODE_ENV` 或 `DEPLOYMENT_ENV` 任一为 `production`。 */
  productionLike: boolean;
  /** 是否走了显式豁免。 */
  overridden: boolean;
  /** 拒绝原因（`allowed=false` 时必有）。 */
  reason?: string;
  /** 放行时的醒目警告（仅「生产 + 显式豁免」才有）。 */
  warning?: string;
};

/**
 * 生产身份判定：两个变量取「或」而不是「与」。
 *
 * 因为误跑的两种姿势都真实存在：容器里 `DEPLOYMENT_ENV=production` 但 `NODE_ENV` 没设；
 * 或者拿生产构建（`NODE_ENV=production`）在本地连了生产库。任一命中就不该自动灌种子。
 */
export function isProductionSeedContext(env: SeedGuardEnv): boolean {
  return env.NODE_ENV === "production" || env.DEPLOYMENT_ENV === "production";
}

/** 只在首次初始化时读取管理员配置，校验失败时只记录字段和原因。 */
export function coreSeedConfig(env: SeedGuardEnv) {
  const email = (env.SEED_CORE_ADMIN_EMAIL?.trim() || "admin@zming.de").toLowerCase();
  const password = env.SEED_CORE_ADMIN_PASSWORD ?? "";
  const displayName = env.SEED_CORE_ADMIN_NAME?.trim() || "Admin";
  const orgName = env.SEED_CORE_ORG_NAME?.trim() || "子铭科技有限公司";
  const orgSlug = env.SEED_CORE_ORG_SLUG?.trim() || "ziming";
  const issues: string[] = [];
  if (!z.email().max(254).safeParse(email).success) {
    issues.push("SEED_CORE_ADMIN_EMAIL 格式不合法");
  } else if (email.endsWith("@" + DEMO_EMAIL_DOMAIN) || email === "owner@example.invalid") {
    issues.push("SEED_CORE_ADMIN_EMAIL 不得使用演示邮箱");
  }
  if (!password || password === DEMO_PASSWORD) {
    issues.push("SEED_CORE_ADMIN_PASSWORD 必须设置独立管理员口令");
  } else {
    for (const issue of passwordPolicyIssues(password)) issues.push("SEED_CORE_ADMIN_PASSWORD " + issue);
  }
  if (displayName.length > 120 || DEMO_DISPLAY_NAMES.some((name) => name === displayName)) {
    issues.push("SEED_CORE_ADMIN_NAME 最多 120 字符且不得使用演示显示名");
  }
  if (orgName.length > 160) issues.push("SEED_CORE_ORG_NAME 最多 160 字符");
  if (!/^[a-z0-9][a-z0-9-]{1,79}$/.test(orgSlug)) {
    issues.push("SEED_CORE_ORG_SLUG 仅支持小写字母、数字及连字符，2–80 位");
  }
  if (!env.SIGNING_KEY_DIR?.trim() || (isProductionSeedContext(env) && resolve(env.SIGNING_KEY_DIR) === resolve(".keys"))) {
    issues.push("SIGNING_KEY_DIR 必须显式指定，生产环境须使用独立目录");
  }
  if (issues.length) throw new Error(["SEED_MODE=core 配置错误", ...issues].join("\n"));
  return { email, password, displayName, orgName, orgSlug };
}

export function seedGuardDecision(env: SeedGuardEnv, reset = false): SeedGuardDecision {
  const productionLike = isProductionSeedContext(env);
  const refuse = (reason: string) => ({ allowed: false, productionLike, overridden: false, reason });
  const mode = env.SEED_MODE ?? "full";
  if (mode !== "core" && mode !== "full") {
    return refuse("SEED_MODE 仅支持 core 或 full，已取消操作。");
  }
  if (reset && (productionLike || mode === "core")) {
    return refuse("拒绝执行 db:reset：生产环境及 core 模式禁止重置数据库。");
  }
  if (mode === "core" || reset) {
    const raw = env.LICENSE_DB_URL ?? "";
    const url = URL.canParse(raw) ? new URL(raw) : null;
    if (!url || !/^postgres(ql)?:$/.test(url.protocol) || !url.hostname || url.pathname.length <= 1) {
      return refuse("请显式指定包含主机和数据库名的 PostgreSQL LICENSE_DB_URL。");
    }
  }
  if (mode === "core") return { allowed: true, productionLike, overridden: false };
  if (env.SEED_CORE_ADMIN_PASSWORD !== undefined) {
    return refuse("检测到 SEED_CORE_ADMIN_PASSWORD，请指定 SEED_MODE=core 后再执行首启。");
  }
  // 只认精确的 "true"：写成 1 / yes / TRUE 一律视为没有豁免，宁可让人重跑一次，
  // 也不要因为一个拼写松弛的开关把生产库清空。
  const overridden = env[ALLOW_DEMO_SEED] === "true";

  if (!productionLike) {
    return { allowed: true, productionLike: false, overridden: false };
  }

  if (!overridden) {
    return {
      allowed: false,
      productionLike: true,
      overridden: false,
      reason: [
        "拒绝执行 seed：当前是生产身份（NODE_ENV 或 DEPLOYMENT_ENV 为 production）。",
        "prisma/seed.ts 会先 TRUNCATE 30 张业务表再灌演示数据，这会把生产数据清空。",
        "生产空库首次初始化请指定 SEED_MODE=core 并设置管理员口令。",
        `演示实例可显式设置 ${ALLOW_DEMO_SEED}=true。`,
        "开发与沙箱环境不受影响，无需设置该变量。",
      ].join("\n"),
    };
  }

  return {
    allowed: true,
    productionLike: true,
    overridden: true,
    warning: [
      "================================================================",
      `⚠️  ${ALLOW_DEMO_SEED}=true：正在以生产身份执行演示种子数据！`,
      "⚠️  这会清空 30 张业务表（TRUNCATE ... RESTART IDENTITY CASCADE）。",
      "⚠️  灌进去的账号密码是公开的演示口令，灌完必须立刻改密或删除。",
      "================================================================",
    ].join("\n"),
  };
}
