import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/v1/auth/forgot-password/route";
import { config } from "@/lib/config";
import { prisma } from "@/lib/db";
import { resetRateLimit } from "@/lib/http/rate-limit";

vi.mock("@/lib/config", () => ({ config: { appBaseUrl: "http://localhost:3000" } }));
vi.mock("@/lib/db", () => ({
  prisma: {
    users: { findFirst: vi.fn(async () => ({ id: "test-user" })) },
    password_reset_tokens: { create: vi.fn() },
    organization_memberships: { findFirst: vi.fn(async () => null) },
  },
}));

async function requestReset(email: string) {
  const response = await POST(new NextRequest("http://localhost:3000/api/v1/auth/forgot-password", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email }),
  }));
  expect(response.status).toBe(200);
  return (await response.json()).data;
}

describe("找回密码", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRateLimit("forgot:unknown");
    Object.assign(config, { deploymentEnv: "development", isProduction: false, devMailSink: true });
  });

  it.each([
    { deploymentEnv: "production", isProduction: true, devMailSink: false },
    { deploymentEnv: "production", isProduction: false, devMailSink: true },
    { deploymentEnv: "sandbox", isProduction: true, devMailSink: true },
    { deploymentEnv: "development", isProduction: false, devMailSink: false },
  ])("自助找回关闭时统一响应且不创建令牌 $deploymentEnv / $isProduction / $devMailSink", async (settings) => {
    Object.assign(config, settings);
    const expected = { submitted: false, mailDeliveryConfigured: false, devResetUrl: null };
    expect(await requestReset("registered@example.invalid")).toEqual(expected);
    expect(await requestReset("unknown@example.invalid")).toEqual(expected);
    expect(prisma.users.findFirst).not.toHaveBeenCalled();
    expect(prisma.password_reset_tokens.create).not.toHaveBeenCalled();
  });

  it("本地开发回显重置链接，同时如实报告邮件投递状态", async () => {
    const result = await requestReset("registered@example.invalid");
    expect(result.submitted).toBe(true);
    expect(result.mailDeliveryConfigured).toBe(false);
    expect(result.devResetUrl).toMatch(/^http:\/\/localhost:3000\/reset-password\?token=.+/);
    expect(prisma.password_reset_tokens.create).toHaveBeenCalledTimes(1);
  });
});
