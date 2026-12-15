import { describe, expect, it } from "vitest";

import { adminJson, desktopContext, issueLicense, login, prepareActivation, publicJson } from "./support";

const ownerSession = () => login("owner@example.invalid", "DEMO_ONLY_NotForProd_2026");

describe("激活令牌并发消费", () => {
  it("同一设备挑战并发提交时只允许一个请求成功", async () => {
    const session = await ownerSession();
    const context = await desktopContext(session);
    const issued = await issueLicense(session, context, { maxDevices: 1, maxActivationCount: 3 });
    const prepared = await prepareActivation(issued.licenseKey, "challenge-race");

    const results = await Promise.all([
      publicJson("/api/v1/activations", {
        body: prepared.body,
        idempotencyKey: `challenge-race-a-${issued.id}`,
      }),
      publicJson("/api/v1/activations", {
        body: prepared.body,
        idempotencyKey: `challenge-race-b-${issued.id}`,
      }),
    ]);

    expect(results.map((result) => result.status).sort()).toEqual([201, 409]);
    const rejected = results.find((result) => result.status === 409)!;
    expect(rejected.json.code).toBe("IDEMPOTENCY_CONFLICT");

    const detail = await adminJson<{ license: { activeDevices: number; activationCount: number } }>(
      session,
      `/api/v1/admin/licenses/${issued.id}`,
    );
    expect(detail.status).toBe(200);
    expect(detail.json.data!.license.activeDevices).toBe(1);
    expect(detail.json.data!.license.activationCount).toBe(1);
  });

  it("同一 refresh token 并发心跳触发家族吊销，最多返回一个新 token", async () => {
    const session = await ownerSession();
    const context = await desktopContext(session);
    const issued = await issueLicense(session, context, { maxDevices: 1, maxActivationCount: 3 });
    const prepared = await prepareActivation(issued.licenseKey, "refresh-race");
    const activation = await publicJson<{ refresh_token: string }>("/api/v1/activations", {
      body: prepared.body,
      idempotencyKey: `refresh-race-activate-${issued.id}`,
    });
    expect(activation.status).toBe(201);

    const refreshToken = activation.json.data!.refresh_token;
    const results = await Promise.all([
      publicJson<{ refresh_token: string }>("/api/v1/activations/heartbeat", {
        body: { refresh_token: refreshToken },
      }),
      publicJson<{ refresh_token: string }>("/api/v1/activations/heartbeat", {
        body: { refresh_token: refreshToken },
      }),
    ]);

    expect(results.map((result) => result.status).sort()).toEqual([200, 401]);
    const winner = results.find((result) => result.status === 200)!;
    expect(winner.json.data!.refresh_token).toBeTruthy();

    const revokedFamily = await publicJson("/api/v1/activations/heartbeat", {
      body: { refresh_token: winner.json.data!.refresh_token },
    });
    expect(revokedFamily.status).toBe(401);
  });
});
