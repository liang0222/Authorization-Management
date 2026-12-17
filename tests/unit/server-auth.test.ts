import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ credentialFindFirst: vi.fn() }));

vi.mock("@/lib/db", () => ({
  prisma: { product_credentials: { findFirst: mocks.credentialFindFirst } },
}));

import { assertServerCredentialScope, type ServerIdentity } from "@/lib/services/server-auth";

const identity: ServerIdentity = {
  organizationId: "11111111-1111-4111-8111-111111111111",
  productId: "22222222-2222-4222-8222-222222222222",
  credentialId: "33333333-3333-4333-8333-333333333333",
  clientId: "pc_test_server_auth",
  subject: "test",
};

describe("服务端凭证实时权限", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.credentialFindFirst.mockResolvedValue({
      scopes: ["server:check"],
      expires_at: null,
      products: { status: "active" },
    });
  });

  it("只在凭证仍有效、产品仍启用且 scope 仍授予时通过", async () => {
    await expect(assertServerCredentialScope(identity, "server:check")).resolves.toBeUndefined();
    expect(mocks.credentialFindFirst).toHaveBeenCalledWith({
      where: {
        id: identity.credentialId,
        organization_id: identity.organizationId,
        product_id: identity.productId,
        client_id: identity.clientId,
        credential_type: "confidential_server",
        status: "active",
        environment: expect.any(String),
      },
      select: { scopes: true, expires_at: true, products: { select: { status: true } } },
    });
  });

  it("即使访问令牌的签名和 scope 有效，也会拒绝已停用产品", async () => {
    mocks.credentialFindFirst.mockResolvedValue({
      scopes: ["server:check"],
      expires_at: null,
      products: { status: "inactive" },
    });

    await expect(assertServerCredentialScope(identity, "server:check")).rejects.toMatchObject({
      status: 403,
      code: "PRODUCT_DISABLED",
    });
  });

  it("凭证当前已撤销 scope 时拒绝旧访问令牌", async () => {
    mocks.credentialFindFirst.mockResolvedValue({
      scopes: ["server:assign"],
      expires_at: null,
      products: { status: "active" },
    });

    await expect(assertServerCredentialScope(identity, "server:check")).rejects.toMatchObject({
      status: 403,
      code: "FORBIDDEN",
    });
  });

  it("凭证停用或过期时拒绝访问", async () => {
    mocks.credentialFindFirst.mockResolvedValueOnce(null);
    await expect(assertServerCredentialScope(identity, "server:check")).rejects.toMatchObject({
      status: 401,
      code: "CLIENT_AUTH_FAILED",
    });

    mocks.credentialFindFirst.mockResolvedValueOnce({
      scopes: ["server:check"],
      expires_at: new Date(Date.now() - 1),
      products: { status: "active" },
    });
    await expect(assertServerCredentialScope(identity, "server:check")).rejects.toMatchObject({
      status: 401,
      code: "CLIENT_AUTH_FAILED",
    });
  });
});
