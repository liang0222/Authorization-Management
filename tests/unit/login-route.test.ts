import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  userFindFirst: vi.fn(),
  userUpdate: vi.fn(),
  membershipFindMany: vi.fn(),
  verifyPassword: vi.fn(),
  verifyTotp: vi.fn(),
  createSession: vi.fn(),
  writeAudit: vi.fn(),
  checkRateLimit: vi.fn(),
  recordFailure: vi.fn(),
  resetRateLimit: vi.fn(),
  observeLoginFailure: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    users: { findFirst: mocks.userFindFirst, update: mocks.userUpdate },
    organization_memberships: { findMany: mocks.membershipFindMany },
  },
}));
vi.mock("@/lib/auth/password", () => ({ verifyPassword: mocks.verifyPassword }));
vi.mock("@/lib/auth/totp", () => ({ verifyTotp: mocks.verifyTotp }));
vi.mock("@/lib/auth/secretbox", () => ({ openSecret: vi.fn() }));
vi.mock("@/lib/auth/session", () => ({
  CSRF_COOKIE: "lic_csrf",
  SESSION_COOKIE: "lic_session",
  createSession: mocks.createSession,
  csrfCookieOptions: () => ({ path: "/" }),
  sessionCookieOptions: () => ({ path: "/" }),
}));
vi.mock("@/lib/domain/audit", () => ({ writeAudit: mocks.writeAudit }));
vi.mock("@/lib/http/rate-limit", () => ({
  checkRateLimit: mocks.checkRateLimit,
  recordFailure: mocks.recordFailure,
  resetRateLimit: mocks.resetRateLimit,
}));
vi.mock("@/lib/services/security-alerts", () => ({ observeLoginFailure: mocks.observeLoginFailure }));

import { POST } from "@/app/api/v1/auth/login/route";

const firstOrganizationId = "00000000-0000-4000-8000-000000000001";
const secondOrganizationId = "00000000-0000-4000-8000-000000000002";

function membership(id: string, name: string) {
  return {
    id: `membership-${id}`,
    organization_id: id,
    roles: { id: `role-${id}`, code: "admin", name: "管理员" },
    organizations: {
      id,
      name,
      slug: `org-${name}`,
      timezone: "UTC",
      status: "active",
    },
  };
}

function loginRequest(body: Record<string, unknown>) {
  return new NextRequest("http://localhost/api/v1/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "person@example.test", password: "correct-password", ...body }),
  });
}

describe("登录组织选择路由", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.userFindFirst.mockResolvedValue({
      id: "user-id",
      email: "person@example.test",
      display_name: "Test User",
      password_hash: "hash",
      status: "active",
      mfa_enabled: false,
      mfa_secret_enc: null,
    });
    mocks.userUpdate.mockResolvedValue({});
    mocks.membershipFindMany.mockResolvedValue([
      membership(firstOrganizationId, "First Organization"),
      membership(secondOrganizationId, "Second Organization"),
    ]);
    mocks.verifyPassword.mockResolvedValue(true);
    mocks.verifyTotp.mockReturnValue(true);
    mocks.checkRateLimit.mockReturnValue({ allowed: true, retryAfterSeconds: 0 });
    mocks.createSession.mockResolvedValue({
      token: "session-token",
      csrfToken: "csrf-token",
      expiresAt: new Date(Date.now() + 60_000),
    });
    mocks.writeAudit.mockResolvedValue(undefined);
  });

  it("returns eligible organization choices after credential validation without issuing cookies", async () => {
    const response = await POST(loginRequest({}));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data.organizationSelectionRequired).toBe(true);
    expect(body.data.organizations.map((item: { id: string }) => item.id)).toEqual([
      firstOrganizationId,
      secondOrganizationId,
    ]);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.userUpdate).not.toHaveBeenCalled();
  });

  it("binds the session to the organization explicitly selected by the user", async () => {
    const response = await POST(loginRequest({ organizationId: secondOrganizationId }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data.organization.id).toBe(secondOrganizationId);
    expect(mocks.createSession).toHaveBeenCalledWith(expect.objectContaining({
      userId: "user-id",
      organizationId: secondOrganizationId,
    }));
    expect(response.headers.get("set-cookie")).toContain("lic_session=session-token");
  });

  it("rejects an organization the user does not belong to without creating a session", async () => {
    const response = await POST(loginRequest({ organizationId: "00000000-0000-4000-8000-000000000099" }));
    const body = await response.json();

    expect(response.status).toBe(403);
    expect(body.code).toBe("FORBIDDEN");
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it("does not reveal organization names until MFA succeeds", async () => {
    mocks.userFindFirst.mockResolvedValue({
      id: "user-id",
      email: "person@example.test",
      display_name: "Test User",
      password_hash: "hash",
      status: "active",
      mfa_enabled: true,
      mfa_secret_enc: "encrypted-secret",
    });

    const response = await POST(loginRequest({}));
    const body = await response.json();

    expect(response.status).toBe(401);
    expect(body.code).toBe("MFA_REQUIRED");
    expect(mocks.membershipFindMany).not.toHaveBeenCalled();
  });
});
