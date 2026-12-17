import { randomInt, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { currentTotp, generateTotpSecret } from "@/lib/auth/totp";
import { hashPassword } from "@/lib/auth/password";
import { sealSecret } from "@/lib/auth/secretbox";
import type { PrismaClient } from "@/generated/prisma/client";

const BASE = process.env.TEST_BASE_URL ?? "http://127.0.0.1:3000";
const PASSWORD = "Mfa-RateLimit-Test#2026";

let prisma: PrismaClient | undefined;
let testUserId: string | undefined;
let email = "";
let totpSecret = "";
let sourceIp = "";

describe("MFA 登录失败限流", () => {
  beforeAll(async () => {
    const databaseUrl = process.env.LICENSE_DB_URL ?? "";
    if (!databaseUrl.includes("licensing_stage5")) {
      throw new Error(
        `拒绝在非阶段5临时库上运行 MFA 限流测试（LICENSE_DB_URL=${databaseUrl ? "<已设置但不是阶段库>" : "<未设置>"}）。`,
      );
    }

    ({ prisma } = await import("@/lib/db"));
    const organization = await prisma.organizations.findFirstOrThrow({
      where: { slug: "xinglan-software" },
      select: { id: true },
    });
    const ownerRole = await prisma.roles.findFirstOrThrow({
      where: { organization_id: organization.id, code: "owner" },
      select: { id: true },
    });

    const suffix = randomUUID().replaceAll("-", "");
    email = `mfa-rate-limit-${suffix}@example.test`;
    sourceIp = `198.51.100.${randomInt(1, 255)}`;
    totpSecret = generateTotpSecret();

    const user = await prisma.users.create({
      data: {
        email,
        password_hash: await hashPassword(PASSWORD),
        display_name: "MFA rate limit test",
        status: "active",
        mfa_enabled: true,
        mfa_secret_enc: sealSecret(totpSecret),
      },
      select: { id: true },
    });
    testUserId = user.id;
    await prisma.organization_memberships.create({
      data: { organization_id: organization.id, user_id: user.id, role_id: ownerRole.id, status: "active" },
    });
  });

  afterAll(async () => {
    if (!prisma || !testUserId) return;
    await prisma.organization_memberships.deleteMany({ where: { user_id: testUserId } });
    await prisma.users.delete({ where: { id: testUserId } });
  });

  it("缺少 OTP 不消耗额度，错误 OTP 累计到邮箱/IP 限额", async () => {
    const attemptLogin = async (totp?: string) => {
      const response = await fetch(`${BASE}/api/v1/auth/login`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": sourceIp,
        },
        body: JSON.stringify({ email, password: PASSWORD, ...(totp ? { totp } : {}) }),
      });
      return { response, body: await response.json() };
    };

    const missingOtp = await attemptLogin();
    expect(missingOtp.response.status).toBe(401);
    expect(missingOtp.body.code).toBe("MFA_REQUIRED");

    // Choose a value outside several neighboring TOTP windows so a window
    // boundary during the requests cannot accidentally turn a failure valid.
    const nextInvalidOtp = () => {
      const now = Date.now();
      const validCodes = new Set(
        Array.from({ length: 7 }, (_, index) => currentTotp(totpSecret, new Date(now + (index - 3) * 30_000))),
      );
      let code: string;
      do {
        code = randomInt(0, 1_000_000).toString().padStart(6, "0");
      } while (validCodes.has(code));
      return code;
    };

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const failure = await attemptLogin(nextInvalidOtp());
      expect(failure.response.status).toBe(401);
      expect(failure.body.code).toBe("CLIENT_AUTH_FAILED");
    }

    const limited = await attemptLogin(nextInvalidOtp());
    expect(limited.response.status).toBe(429);
    expect(limited.body.code).toBe("RATE_LIMITED");
  });
});
