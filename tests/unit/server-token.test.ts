import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ signingKeyFindUnique: vi.fn() }));

vi.mock("@/lib/db", () => ({
  prisma: { signing_keys: { findUnique: mocks.signingKeyFindUnique } },
}));

import { config } from "@/lib/config";
import { looksLikeServerToken, verifyServerToken, type ServerTokenClaims } from "@/lib/services/server-token";

const kid = "sk_test_server_access";
const organizationId = "11111111-1111-4111-8111-111111111111";
const productId = "22222222-2222-4222-8222-222222222222";
const credentialId = "33333333-3333-4333-8333-333333333333";
const clientId = "pc_test_server_access";
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const publicKeyDer = publicKey.export({ type: "spki", format: "der" });

function makeToken(claimOverrides: Partial<ServerTokenClaims> = {}) {
  const now = Math.floor(Date.now() / 1000);
  const claims: ServerTokenClaims = {
    iss: "ziming-license",
    aud: config.assertionAudience,
    sub: credentialId,
    iat: now,
    exp: now + 300,
    jti: "st_test_token_id",
    token_use: "server_access",
    org: organizationId,
    pid: productId,
    cid: clientId,
    scope: ["server:check"],
    ...claimOverrides,
  };
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ alg: "EdDSA", typ: "JWT", kid });
  const payload = encode(claims);
  const signingInput = `${header}.${payload}`;
  const signature = cryptoSign(null, Buffer.from(signingInput), privateKey).toString("base64url");
  return `${signingInput}.${signature}`;
}

describe("服务端访问令牌", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.signingKeyFindUnique.mockResolvedValue({
      id: "signing-key-id",
      public_key: publicKeyDer,
      status: "active",
      organization_id: organizationId,
      product_id: null,
      not_before: new Date(Date.now() - 60_000),
      not_after: null,
    });
  });

  it("识别 server_access 并验证签名、受众、租户与声明", async () => {
    const token = makeToken();

    expect(looksLikeServerToken(token)).toBe(true);
    await expect(verifyServerToken(token)).resolves.toMatchObject({
      ok: true,
      identity: { organizationId, productId, credentialId, clientId },
      claims: { scope: ["server:check"], token_use: "server_access" },
    });
    expect(mocks.signingKeyFindUnique).toHaveBeenCalledWith({
      where: { kid },
      select: {
        id: true,
        public_key: true,
        status: true,
        organization_id: true,
        product_id: true,
        not_before: true,
        not_after: true,
      },
    });
  });

  it("拒绝篡改签名、过期令牌、吊销密钥和跨组织密钥声明", async () => {
    const token = makeToken();
    const [header, payload, signature] = token.split(".");
    const tamperedPayload = Buffer.from(
      JSON.stringify({ ...JSON.parse(Buffer.from(payload, "base64url").toString()), scope: ["server:assign"] }),
    ).toString("base64url");
    await expect(verifyServerToken(`${header}.${tamperedPayload}.${signature}`)).resolves.toMatchObject({
      ok: false,
      reason: "bad_signature",
    });

    const expiredAt = Math.floor(Date.now() / 1000) - 1;
    await expect(verifyServerToken(makeToken({ iat: expiredAt - 300, exp: expiredAt }))).resolves.toMatchObject({
      ok: false,
      reason: "expired",
    });

    mocks.signingKeyFindUnique.mockResolvedValueOnce({
      id: "signing-key-id",
      public_key: publicKeyDer,
      status: "revoked",
      organization_id: organizationId,
      product_id: null,
      not_before: new Date(Date.now() - 60_000),
      not_after: null,
    });
    await expect(verifyServerToken(token)).resolves.toMatchObject({ ok: false, reason: "unknown_key" });

    mocks.signingKeyFindUnique.mockResolvedValueOnce({
      id: "signing-key-id",
      public_key: publicKeyDer,
      status: "active",
      organization_id: "44444444-4444-4444-8444-444444444444",
      product_id: null,
      not_before: new Date(Date.now() - 60_000),
      not_after: null,
    });
    await expect(verifyServerToken(token)).resolves.toMatchObject({ ok: false, reason: "bad_signature" });
  });

  it("拒绝尚未生效或已超出有效期的签名密钥", async () => {
    const token = makeToken();
    mocks.signingKeyFindUnique.mockResolvedValueOnce({
      id: "signing-key-id",
      public_key: publicKeyDer,
      status: "active",
      organization_id: organizationId,
      product_id: null,
      not_before: new Date(Date.now() + 60_000),
      not_after: null,
    });
    await expect(verifyServerToken(token)).resolves.toMatchObject({ ok: false, reason: "unknown_key" });

    mocks.signingKeyFindUnique.mockResolvedValueOnce({
      id: "signing-key-id",
      public_key: publicKeyDer,
      status: "retiring",
      organization_id: organizationId,
      product_id: null,
      not_before: new Date(Date.now() - 60_000),
      not_after: new Date(Date.now() - 1),
    });
    await expect(verifyServerToken(token)).resolves.toMatchObject({ ok: false, reason: "unknown_key" });
  });

  it("拒绝过期时间不晚于签发时间的签名令牌", async () => {
    const now = Math.floor(Date.now() / 1000);
    await expect(verifyServerToken(makeToken({ iat: now + 30, exp: now + 30 }))).resolves.toMatchObject({
      ok: false,
      reason: "malformed",
    });
  });

  it("普通 client assertion 不会被识别为服务端访问令牌", () => {
    const now = Math.floor(Date.now() / 1000);
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const assertion = `${encode({ alg: "EdDSA", kid })}.${encode({ iat: now, exp: now + 60, jti: "assertion-1" })}.signature`;

    expect(looksLikeServerToken(assertion)).toBe(false);
  });
});
