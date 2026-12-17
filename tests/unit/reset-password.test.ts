import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  let used = false;
  const token = {
    id: "token-id",
    user_id: "11111111-1111-4111-8111-111111111111",
    used_at: null as Date | null,
    expires_at: new Date(Date.now() + 60_000),
  };
  const prisma = {
    password_reset_tokens: {
      findUnique: vi.fn(async () => ({ ...token, used_at: used ? new Date() : null })),
      updateMany: vi.fn(async ({ where }: { where: { id?: string } }) => {
        if (where.id && used) return { count: 0 };
        if (where.id) used = true;
        return { count: 1 };
      }),
    },
    users: { update: vi.fn() },
    admin_sessions: { updateMany: vi.fn() },
    $queryRaw: vi.fn(),
    $transaction: vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => callback(prisma)),
    reset: () => { used = false; },
  };
  return { prisma };
});

vi.mock("@/lib/db", () => ({ prisma: mocks.prisma }));

import { POST } from "@/app/api/v1/auth/reset-password/route";

async function resetPassword() {
  return POST(new NextRequest("http://localhost:3000/api/v1/auth/reset-password", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: "a-valid-reset-token-long-enough", password: "SecurePass123" }),
  }));
}

describe("重置密码令牌消费", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.prisma.reset();
  });

  it("单次消费令牌，并在同一事务里改密与吊销会话", async () => {
    const response = await resetPassword();
    expect(response.status).toBe(200);
    expect(mocks.prisma.$transaction).toHaveBeenCalledOnce();
    expect(mocks.prisma.$queryRaw).toHaveBeenCalledOnce();
    expect(mocks.prisma.password_reset_tokens.updateMany).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: expect.objectContaining({
          id: "token-id",
          used_at: null,
          expires_at: expect.objectContaining({ gt: expect.any(Date) }),
        }),
      }),
    );
    expect(mocks.prisma.users.update).toHaveBeenCalledOnce();
    expect(mocks.prisma.admin_sessions.updateMany).toHaveBeenCalledOnce();
  });

  it("同一令牌第二次提交被拒绝，密码不会再次更新", async () => {
    expect((await resetPassword()).status).toBe(200);
    const response = await resetPassword();
    expect(response.status).toBe(400);
    expect(mocks.prisma.users.update).toHaveBeenCalledOnce();
  });
});
