import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  adminSessionFindUnique: vi.fn(),
  membershipFindFirst: vi.fn(),
  rolePermissionsFindMany: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    admin_sessions: { findUnique: mocks.adminSessionFindUnique },
    organization_memberships: { findFirst: mocks.membershipFindFirst },
    role_permissions: { findMany: mocks.rolePermissionsFindMany },
  },
}));

import { resolveSession } from "@/lib/auth/session";

const session = {
  id: "session-id",
  organization_id: "organization-id",
  user_id: "user-id",
  token_hash: Buffer.alloc(32),
  csrf_token_hash: Buffer.alloc(32),
  expires_at: new Date(Date.now() + 60_000),
  revoked_at: null,
  users: {
    id: "user-id",
    email: "user@example.invalid",
    display_name: "User",
    mfa_enabled: false,
    status: "active",
  },
  organizations: {
    id: "organization-id",
    name: "Organization",
    slug: "organization",
    timezone: "UTC",
    settings: {},
    status: "active",
  },
};

describe("会话 RBAC 权限", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.adminSessionFindUnique.mockResolvedValue(session);
    mocks.membershipFindFirst.mockImplementation(async ({ where }: { where: { organization_id: string; user_id: string } }) => ({
      organization_id: where.organization_id,
      user_id: where.user_id,
      role_id: "role-id",
      roles: { id: "role-id", code: "custom", name: "Custom" },
    }));
    mocks.rolePermissionsFindMany.mockResolvedValue([]);
  });

  it.each(["owner", "admin", "operator", "viewer"]) (
    "数据库中没有显式权限时，预设角色 %s 不会被自动扩权",
    async (roleCode) => {
      mocks.membershipFindFirst.mockImplementationOnce(async ({ where }: { where: { organization_id: string; user_id: string } }) => ({
        organization_id: where.organization_id,
        user_id: where.user_id,
        role_id: "role-id",
        roles: { id: "role-id", code: roleCode, name: roleCode },
      }));

      const resolved = await resolveSession("session-token");

      expect(resolved?.permissions).toEqual(new Set());
    },
  );

  it("自定义角色在数据库中没有显式权限时也保持无权限", async () => {
    const resolved = await resolveSession("session-token");

    expect(resolved?.permissions).toEqual(new Set());
  });

  it("保留数据库中显式授予的权限", async () => {
    mocks.rolePermissionsFindMany.mockResolvedValue([{ permission_code: "license:read" }]);

    const resolved = await resolveSession("session-token");

    expect(resolved?.permissions).toEqual(new Set(["license:read"]));
  });
});
