import { createPrivateKey, randomUUID, sign as cryptoSign } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";

import {
  adminJson,
  desktopContext,
  issueLicense,
  login,
  prepareActivation,
  PUBLIC_CLIENT_ID,
  type ApiResult,
  type Session,
} from "./support";
import { config } from "@/lib/config";

const BASE = process.env.TEST_BASE_URL ?? "http://127.0.0.1:3000";
const ownerSession = () => login("owner@example.invalid", "DEMO_ONLY_NotForProd_2026");

let owner: Session;
let productId = "";
let secondProductId = "";

async function createPublicClient(productId: string, name: string, scopes: string[]) {
  const result = await adminJson<{ clientId: string }>(owner, "/api/v1/admin/credentials", {
    method: "POST",
    body: JSON.stringify({ name, productId, type: "public_client", scopes }),
  });
  expect(result.status).toBe(201);
  return result.json.data!.clientId;
}

function makeServerAssertion(input: { credentialId: string; clientId: string; privateKeyPem: string }) {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ alg: "EdDSA", kid: input.credentialId });
  const payload = encode({
    iss: input.clientId,
    sub: "scope-binding-integration-test",
    aud: config.assertionAudience,
    iat: now,
    exp: now + 120,
    jti: randomUUID(),
  });
  const signingInput = `${header}.${payload}`;
  const signature = cryptoSign(null, Buffer.from(signingInput), createPrivateKey(input.privateKeyPem));
  return `${signingInput}.${signature.toString("base64url")}`;
}

function publicRequest<T>(
  path: string,
  options: {
    clientId?: string;
    token?: string;
    idempotencyKey?: string;
    body?: unknown;
    method?: string;
  } = {},
): Promise<ApiResult<T>> {
  const headers: Record<string, string> = { "x-client-id": options.clientId ?? PUBLIC_CLIENT_ID };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.idempotencyKey) headers["idempotency-key"] = options.idempotencyKey;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  return fetch(`${BASE}${path}`, {
    method: options.method ?? "POST",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  }).then(async (response) => ({
    status: response.status,
    json: (await response.json()) as ApiResult<T>["json"],
    headers: response.headers,
  }));
}

describe("公开客户端 scope 与 token 绑定", () => {
  beforeAll(async () => {
    const databaseUrl = process.env.LICENSE_DB_URL ?? "";
    if (!databaseUrl.includes("licensing_stage5")) {
      throw new Error(
        `拒绝在非阶段5临时库上运行 scope/token binding 测试（LICENSE_DB_URL=${databaseUrl ? "<已设置但不是阶段库>" : "<未设置>"}）。`,
      );
    }

    owner = await ownerSession();
    const context = await desktopContext(owner);
    productId = context.productId;

    const lookups = await adminJson<{ products: Array<{ id: string; status: string }> }>(owner, "/api/v1/admin/lookups");
    secondProductId = lookups.json.data!.products.find(
      (product) => product.id !== productId && product.status === "active",
    )!.id;
  });

  it("每个生命周期端点要求对应 scope，refresh token 与产品绑定", async () => {
    const suffix = randomUUID();
    const noScopeClient = await createPublicClient(productId, `scope-less ${suffix}`, ["license:validate"]);
    const offlineClient = await createPublicClient(productId, `offline grant ${suffix}`, [
      "offline:grant",
      "entitlements:read",
    ]);
    const otherProductHeartbeatClient = await createPublicClient(
      secondProductId,
      `other-product heartbeat ${suffix}`,
      ["activation:heartbeat"],
    );

    const context = await desktopContext(owner);
    const issued = await issueLicense(owner, context, {
      maxDevices: 2,
      offlineAllowed: true,
      offlineGraceSeconds: 3600,
    });
    const prepared = await prepareActivation(issued.licenseKey, `scope-binding-${suffix.slice(0, 8)}`);
    const activated = await publicRequest<{ activation_id: string; access_token: string; refresh_token: string }>(
      "/api/v1/activations",
      { body: prepared.body, idempotencyKey: `scope-create-${suffix}` },
    );
    expect(activated.status).toBe(201);

    const noScopeChallenge = await publicRequest("/api/v1/activation-challenges", {
      clientId: noScopeClient,
      body: {
        device: {
          device_instance_id: `scope_${suffix.slice(0, 16)}`,
          platform: "windows",
          public_key: prepared.publicKeyB64,
        },
      },
    });
    expect(noScopeChallenge.status).toBe(403);

    const noScopeHeartbeat = await publicRequest("/api/v1/activations/heartbeat", {
      clientId: noScopeClient,
      token: activated.json.data!.access_token,
    });
    expect(noScopeHeartbeat.status).toBe(403);

    const noScopeEntitlements = await publicRequest(
      `/api/v1/activations/${activated.json.data!.activation_id}/entitlements`,
      { clientId: noScopeClient, token: activated.json.data!.access_token, method: "GET" },
    );
    expect(noScopeEntitlements.status).toBe(403);

    const noScopeOffline = await publicRequest("/api/v1/offline-grants", {
      clientId: noScopeClient,
      token: activated.json.data!.access_token,
      body: {},
      idempotencyKey: `offline-no-scope-${suffix}`,
    });
    expect(noScopeOffline.status).toBe(403);

    const wrongProductHeartbeat = await publicRequest("/api/v1/activations/heartbeat", {
      clientId: otherProductHeartbeatClient,
      body: { refresh_token: activated.json.data!.refresh_token },
    });
    expect(wrongProductHeartbeat.status).toBe(422);
    expect(wrongProductHeartbeat.json.code).toBe("PRODUCT_MISMATCH");

    const heartbeat = await publicRequest<{ refresh_token: string; access_token: string }>(
      "/api/v1/activations/heartbeat",
      { body: { refresh_token: activated.json.data!.refresh_token } },
    );
    expect(heartbeat.status).toBe(200);

    const rotatedOldTokenDeactivate = await publicRequest("/api/v1/activations/deactivate", {
      body: { refresh_token: activated.json.data!.refresh_token },
      idempotencyKey: `deactivate-old-refresh-${suffix}`,
    });
    expect(rotatedOldTokenDeactivate.status).toBe(401);

    const legacyBearerNoScope = await publicRequest("/api/v1/activations/deactivate", {
      clientId: noScopeClient,
      token: heartbeat.json.data!.access_token,
      body: { reason: "must be scoped" },
      idempotencyKey: `deactivate-no-scope-${suffix}`,
    });
    expect(legacyBearerNoScope.status).toBe(403);

    const deactivated = await publicRequest("/api/v1/activations/deactivate", {
      body: { refresh_token: heartbeat.json.data!.refresh_token },
      idempotencyKey: `deactivate-current-refresh-${suffix}`,
    });
    expect(deactivated.status).toBe(200);

    // An offline grant's body is empty, so replay must be bound to the checked
    // Bearer proof as well as to the public client ID and idempotency key.
    const secondIssued = await issueLicense(owner, context, {
      maxDevices: 1,
      offlineAllowed: true,
      offlineGraceSeconds: 3600,
    });
    const secondPrepared = await prepareActivation(secondIssued.licenseKey, `offline-replay-${suffix.slice(0, 8)}`);
    const secondActivated = await publicRequest<{ access_token: string; refresh_token: string }>("/api/v1/activations", {
      body: secondPrepared.body,
      idempotencyKey: `offline-activation-${suffix}`,
    });
    expect(secondActivated.status).toBe(201);
    const signingKey = await adminJson(owner, "/api/v1/admin/signing-keys", {
      method: "POST",
      body: JSON.stringify({ productId }),
    });
    expect(signingKey.status).toBe(201);
    const activeKeys = await adminJson<{ items: Array<{ productId: string; status: string }> }>(
      owner,
      `/api/v1/admin/signing-keys?productId=${productId}&status=active`,
    );
    expect(activeKeys.status).toBe(200);
    expect(activeKeys.json.data!.items.some((key) => key.productId === productId && key.status === "active")).toBe(true);

    const grantKey = `offline-grant-${suffix}`;
    const grant = await publicRequest<{ serial: string }>("/api/v1/offline-grants", {
      clientId: offlineClient,
      token: secondActivated.json.data!.access_token,
      body: {},
      idempotencyKey: grantKey,
    });
    expect(grant.status, JSON.stringify(grant.json)).toBe(201);

    const missingBearerReplay = await publicRequest("/api/v1/offline-grants", {
      clientId: offlineClient,
      body: {},
      idempotencyKey: grantKey,
    });
    expect(missingBearerReplay.status).toBe(401);

    const invalidBearerReplay = await publicRequest("/api/v1/offline-grants", {
      clientId: offlineClient,
      token: "invalid-activation-token",
      body: {},
      idempotencyKey: grantKey,
    });
    expect(invalidBearerReplay.status).toBe(401);

    const thirdIssued = await issueLicense(owner, context, {
      maxDevices: 1,
      offlineAllowed: true,
      offlineGraceSeconds: 3600,
    });
    const thirdPrepared = await prepareActivation(thirdIssued.licenseKey, `offline-other-token-${suffix.slice(0, 8)}`);
    const thirdActivated = await publicRequest<{ access_token: string }>("/api/v1/activations", {
      body: thirdPrepared.body,
      idempotencyKey: `offline-other-activation-${suffix}`,
    });
    expect(thirdActivated.status).toBe(201);

    const differentValidBearerReplay = await publicRequest("/api/v1/offline-grants", {
      clientId: offlineClient,
      token: thirdActivated.json.data!.access_token,
      body: {},
      idempotencyKey: grantKey,
    });
    expect(differentValidBearerReplay.status).toBe(409);

    const offlineReplay = await publicRequest("/api/v1/offline-grants", {
      clientId: offlineClient,
      token: secondActivated.json.data!.access_token,
      body: {},
      idempotencyKey: grantKey,
    });
    expect(offlineReplay.status).toBe(201);
    expect(offlineReplay.headers.get("x-idempotent-replay")).toBe("true");
    expect(offlineReplay.json.data).toEqual(grant.json.data);

    const directDeactivation = await publicRequest("/api/v1/activations/deactivate", {
      body: { refresh_token: secondActivated.json.data!.refresh_token },
      idempotencyKey: `direct-deactivation-${suffix}`,
    });
    expect(directDeactivation.status).toBe(200);
  });

  it("private_key_jwt 服务端凭证仍需 server:check scope", async () => {
    const createServerCredential = async (scopes: string[], name: string) => {
      const result = await adminJson<{ id: string; clientId: string; privateKeyPem: string }>(
        owner,
        "/api/v1/admin/credentials",
        {
          method: "POST",
          body: JSON.stringify({ name: `${name} ${randomUUID()}`, productId, type: "confidential_server", scopes }),
        },
      );
      expect(result.status).toBe(201);
      return result.json.data!;
    };

    const callCheck = async (credential: { id: string; clientId: string; privateKeyPem: string }) => {
      const assertion = makeServerAssertion({
        credentialId: credential.id,
        clientId: credential.clientId,
        privateKeyPem: credential.privateKeyPem,
      });
      const response = await fetch(`${BASE}/api/v1/server/licenses/check`, {
        method: "POST",
        headers: { authorization: `Bearer ${assertion}`, "content-type": "application/json" },
        body: JSON.stringify({
          identity: { provider: "email", subject_token: "scope-binding-no-customer" },
          required_features: [],
        }),
      });
      return { status: response.status, body: await response.json() };
    };

    const exchangeToken = async (
      credential: { id: string; clientId: string; privateKeyPem: string },
      scope: string,
    ) => {
      const assertion = makeServerAssertion({
        credentialId: credential.id,
        clientId: credential.clientId,
        privateKeyPem: credential.privateKeyPem,
      });
      const response = await fetch(`${BASE}/api/v1/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ grant_type: "private_key_jwt", client_assertion: assertion, scope }),
      });
      return { status: response.status, body: await response.json() };
    };

    const noScopeCredential = await createServerCredential([], "server-check-no-scope");
    const withoutScope = await callCheck(noScopeCredential);
    expect(withoutScope.status).toBe(403);
    expect(withoutScope.body.code).toBe("FORBIDDEN");

    const unauthorizedGrant = await exchangeToken(noScopeCredential, "server:check");
    expect(unauthorizedGrant.status).toBe(400);
    expect(unauthorizedGrant.body.code).toBe("INVALID_SCOPE");

    const scopedCredential = await createServerCredential(
      ["server:check", "server:assign"],
      "server-check-granted",
    );
    const withScope = await callCheck(scopedCredential);
    expect(withScope.status).toBe(200);
    expect(withScope.body.data.authorized).toBe(false);

    const tokenWithoutCheckScope = await exchangeToken(scopedCredential, "server:assign");
    expect(tokenWithoutCheckScope.status, JSON.stringify(tokenWithoutCheckScope.body)).toBe(200);
    const deniedTokenCheck = await fetch(`${BASE}/api/v1/server/licenses/check`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${tokenWithoutCheckScope.body.data.access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        identity: { provider: "email", subject_token: "scope-binding-no-customer" },
        required_features: [],
      }),
    });
    expect(deniedTokenCheck.status).toBe(403);

    const tokenGrant = await exchangeToken(scopedCredential, "server:check");
    expect(tokenGrant.status, JSON.stringify(tokenGrant.body)).toBe(200);
    const tokenCheck = await fetch(`${BASE}/api/v1/server/licenses/check`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${tokenGrant.body.data.access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        identity: { provider: "email", subject_token: "scope-binding-no-customer" },
        required_features: [],
      }),
    });
    expect(tokenCheck.status).toBe(200);
    expect((await tokenCheck.json()).data.authorized).toBe(false);

    const revokedScope = await adminJson(owner, `/api/v1/admin/credentials/${scopedCredential.id}`, {
      method: "PATCH",
      body: JSON.stringify({ scopes: ["server:assign"] }),
    });
    expect(revokedScope.status).toBe(200);
    const staleTokenCheck = await fetch(`${BASE}/api/v1/server/licenses/check`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${tokenGrant.body.data.access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        identity: { provider: "email", subject_token: "scope-binding-no-customer" },
        required_features: [],
      }),
    });
    expect(staleTokenCheck.status).toBe(403);
    expect((await staleTokenCheck.json()).code).toBe("FORBIDDEN");
  });
});
