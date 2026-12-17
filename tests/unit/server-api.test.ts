import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  authenticateServerAssertion: vi.fn(),
  enforceRateLimit: vi.fn(),
  looksLikeServerToken: vi.fn(),
  recordVerification: vi.fn(),
  verifyServerToken: vi.fn(),
}));

vi.mock("@/lib/services/server-auth", () => ({
  authenticateServerAssertion: mocks.authenticateServerAssertion,
  SERVER_ASSERTION_TYPE: "urn:test:assertion",
}));
vi.mock("@/lib/services/server-token", () => ({
  looksLikeServerToken: mocks.looksLikeServerToken,
  verifyServerToken: mocks.verifyServerToken,
}));
vi.mock("@/lib/services/rate-limit-store", () => ({
  enforceRateLimit: mocks.enforceRateLimit,
  ruleForRoute: vi.fn(() => ({ limit: 30, windowSeconds: 60 })),
}));
vi.mock("@/lib/domain/audit", () => ({ recordVerification: mocks.recordVerification }));

import { withServerAssertion } from "@/lib/http/server-api";

const identity = {
  organizationId: "organization-id",
  productId: "product-id",
  credentialId: "credential-id",
  clientId: "client-id",
  subject: "credential-id",
};

describe("服务端 API 认证", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.enforceRateLimit.mockResolvedValue({ limit: 30, remaining: 29, resetSeconds: 60 });
    mocks.recordVerification.mockResolvedValue(undefined);
    mocks.authenticateServerAssertion.mockResolvedValue(identity);
    mocks.looksLikeServerToken.mockReturnValue(false);
  });

  it("Bearer server_access token 先验签并将 token scopes 传给业务入口", async () => {
    const token = "header.payload.signature";
    mocks.looksLikeServerToken.mockReturnValue(true);
    mocks.verifyServerToken.mockResolvedValue({
      ok: true,
      identity,
      claims: { scope: ["server:check"] },
    });
    const handler = vi.fn(async () => Response.json({ ok: true }));

    const response = await withServerAssertion(
      new NextRequest("http://localhost/api/v1/server/licenses/check", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({}),
      }),
      handler,
    );

    expect(response.status).toBe(200);
    expect(mocks.verifyServerToken).toHaveBeenCalledWith(token);
    expect(mocks.authenticateServerAssertion).not.toHaveBeenCalled();
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ identity, tokenScopes: ["server:check"] }));
  });

  it("保留 Bearer private_key_jwt assertion 认证，并标记其没有 token scopes", async () => {
    const assertion = "header.payload.signature";
    const handler = vi.fn(async () => Response.json({ ok: true }));

    const response = await withServerAssertion(
      new NextRequest("http://localhost/api/v1/server/licenses/check", {
        method: "POST",
        headers: { authorization: `Bearer ${assertion}` },
      }),
      handler,
    );

    expect(response.status).toBe(200);
    expect(mocks.verifyServerToken).not.toHaveBeenCalled();
    expect(mocks.authenticateServerAssertion).toHaveBeenCalledWith({
      assertion,
      assertionType: "urn:test:assertion",
    });
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ identity, tokenScopes: null }));
  });

  it("无效 access token 直接拒绝，不回退成 assertion", async () => {
    const token = "header.payload.signature";
    mocks.looksLikeServerToken.mockReturnValue(true);
    mocks.verifyServerToken.mockResolvedValue({ ok: false, reason: "bad_signature" });
    const handler = vi.fn(async () => Response.json({ ok: true }));

    const response = await withServerAssertion(
      new NextRequest("http://localhost/api/v1/server/licenses/check", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      }),
      handler,
    );

    expect(response.status).toBe(401);
    expect(mocks.authenticateServerAssertion).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });
});
