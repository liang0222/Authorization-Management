import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  authenticateServerAssertion: vi.fn(),
  enforceRateLimit: vi.fn(),
  issueServerToken: vi.fn(),
  loadActiveSigningKey: vi.fn(),
  productCredentialFindFirst: vi.fn(),
  recordVerification: vi.fn(),
  signingKeyFindUnique: vi.fn(),
  writeAudit: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    product_credentials: { findFirst: mocks.productCredentialFindFirst },
    signing_keys: { findUnique: mocks.signingKeyFindUnique },
  },
}));
vi.mock("@/lib/config", () => ({
  config: { credentialEnvironment: "production", assertionAudience: "test-audience" },
}));
vi.mock("@/lib/domain/audit", () => ({
  recordVerification: mocks.recordVerification,
  writeAudit: mocks.writeAudit,
}));
vi.mock("@/lib/services/server-auth", () => ({
  authenticateServerAssertion: mocks.authenticateServerAssertion,
  SERVER_ASSERTION_TYPE: "urn:test:assertion",
}));
vi.mock("@/lib/services/rate-limit-store", () => ({
  enforceRateLimit: mocks.enforceRateLimit,
  ruleForRoute: vi.fn(() => ({ limit: 30, windowSeconds: 60 })),
}));
vi.mock("@/lib/services/server-token", () => ({ issueServerToken: mocks.issueServerToken }));
vi.mock("@/lib/domain/signing-key", () => ({ loadActiveSigningKey: mocks.loadActiveSigningKey }));

import { POST } from "@/app/api/v1/oauth/token/route";

const identity = {
  organizationId: "organization-id",
  productId: "product-id",
  credentialId: "credential-id",
  clientId: "client-id",
  subject: "credential-id",
};

async function requestToken(scope: string | string[] | undefined) {
  return POST(
    new NextRequest("http://localhost/api/v1/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grant_type: "private_key_jwt",
        client_assertion: "header.payload.signature",
        ...(scope === undefined ? {} : { scope }),
      }),
    }),
  );
}

describe("OAuth 服务端访问令牌 scope", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authenticateServerAssertion.mockResolvedValue(identity);
    mocks.enforceRateLimit.mockResolvedValue({ limit: 30, remaining: 29, resetSeconds: 60 });
    mocks.productCredentialFindFirst.mockResolvedValue({
      scopes: ["server:check", "server:assign"],
      status: "active",
      client_id: identity.clientId,
    });
    mocks.loadActiveSigningKey.mockResolvedValue({ id: "key-id", kid: "key-kid" });
    mocks.signingKeyFindUnique.mockResolvedValue({ private_key_ref: "key.pem" });
    mocks.issueServerToken.mockResolvedValue({
      access_token: "signed-token",
      token_type: "Bearer",
      expires_in: 900,
      expires_at: new Date(Date.now() + 900_000).toISOString(),
      issued_at: new Date().toISOString(),
      scope: ["server:check"],
      kid: "key-kid",
    });
    mocks.writeAudit.mockResolvedValue(undefined);
    mocks.recordVerification.mockResolvedValue(undefined);
  });

  it("空 scope 凭证不能申请任何显式 scope", async () => {
    mocks.productCredentialFindFirst.mockResolvedValueOnce({
      scopes: [],
      status: "active",
      client_id: identity.clientId,
    });

    const response = await requestToken("server:check");
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.code).toBe("INVALID_SCOPE");
    expect(mocks.issueServerToken).not.toHaveBeenCalled();
  });

  it("只签发凭证当前授权 scope 的子集", async () => {
    const response = await requestToken(["server:check"]);

    expect(response.status).toBe(200);
    expect(mocks.issueServerToken).toHaveBeenCalledWith(
      expect.objectContaining({ identity, scope: ["server:check"] }),
    );
  });

  it("未指定 scope 时默认签发凭证完整授权集合", async () => {
    const response = await requestToken(undefined);

    expect(response.status).toBe(200);
    expect(mocks.issueServerToken).toHaveBeenCalledWith(
      expect.objectContaining({ identity, scope: ["server:check", "server:assign"] }),
    );
  });
});
