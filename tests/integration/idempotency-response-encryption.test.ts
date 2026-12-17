import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { sha256, toPrismaBytes } from "@/lib/auth/totp";
import type { PrismaClient } from "@/generated/prisma/client";
import { pruneExpiredIdempotencyRecords } from "@/lib/services/idempotency-cleanup";
import {
  desktopContext,
  adminJson,
  issueLicense,
  login,
  prepareActivation,
  publicJson,
  type Session,
} from "./support";

const ENVELOPE_KEY = "__idempotency_response_v1";

let prisma: PrismaClient | undefined;
let owner: Session;
let productId = "";
const temporaryIdempotencyKeys: string[] = [];

describe("幂等响应密文与过期清理", () => {
  beforeAll(async () => {
    const databaseUrl = process.env.LICENSE_DB_URL ?? "";
    if (!databaseUrl.includes("licensing_stage5")) {
      throw new Error(
        `拒绝在非阶段5临时库上运行幂等响应测试（LICENSE_DB_URL=${databaseUrl ? "<已设置但不是阶段库>" : "<未设置>"}）。`,
      );
    }

    ({ prisma } = await import("@/lib/db"));
    owner = await login("owner@example.invalid", "DEMO_ONLY_NotForProd_2026");
    const context = await desktopContext(owner);
    productId = context.productId;
  });

  afterAll(async () => {
    if (!prisma || temporaryIdempotencyKeys.length === 0) return;
    await prisma.idempotency_records.deleteMany({
      where: { product_id: productId, scope: "activations", idempotency_key: { in: temporaryIdempotencyKeys } },
    });
  });

  it("加密新响应、解密重放、拒绝过期重放并清除闲置旧明文行", async () => {
    const context = await desktopContext(owner);
    const issued = await issueLicense(owner, context, { maxDevices: 2 });
    const prepared = await prepareActivation(issued.licenseKey, "idempotency-encryption");
    const key = `it-encrypted-${randomUUID()}`;
    temporaryIdempotencyKeys.push(key);

    const first = await publicJson<{ activation_id: string; refresh_token: string }>("/api/v1/activations", {
      body: prepared.body,
      idempotencyKey: key,
    });
    expect(first.status).toBe(201);

    const stored = await prisma!.idempotency_records.findUniqueOrThrow({
      where: {
        product_id_scope_idempotency_key: { product_id: productId, scope: "activations", idempotency_key: key },
      },
    });
    const storedJson = JSON.stringify(stored.response_body);
    expect(storedJson).not.toContain(first.json.data!.refresh_token);
    expect(storedJson).toContain(ENVELOPE_KEY);

    const replay = await publicJson<{ activation_id: string; refresh_token: string }>("/api/v1/activations", {
      body: prepared.body,
      idempotencyKey: key,
    });
    expect(replay.status).toBe(201);
    expect(replay.headers.get("x-idempotent-replay")).toBe("true");
    expect(replay.json.data).toEqual(first.json.data);

    await prisma!.idempotency_records.update({
      where: { id: stored.id },
      data: { expires_at: new Date(Date.now() - 1_000) },
    });
    const expiredReplay = await publicJson("/api/v1/activations", {
      body: prepared.body,
      idempotencyKey: key,
    });
    expect(expiredReplay.status).toBe(409);
    expect(expiredReplay.headers.get("x-idempotent-replay")).toBeNull();
    expect(
      await prisma!.idempotency_records.findUnique({
        where: {
          product_id_scope_idempotency_key: { product_id: productId, scope: "activations", idempotency_key: key },
        },
      }),
    ).toBeNull();

    const product = await prisma!.products.findUniqueOrThrow({
      where: { id: productId },
      select: { organization_id: true },
    });
    const legacyKey = `it-legacy-${randomUUID()}`;
    const rawLegacyRequest = JSON.stringify({ license_key: "legacy-response-compatibility" });
    temporaryIdempotencyKeys.push(legacyKey);
    await prisma!.idempotency_records.create({
      data: {
        organization_id: product.organization_id,
        product_id: productId,
        scope: "activations",
        idempotency_key: legacyKey,
        request_hash: toPrismaBytes(sha256(rawLegacyRequest)),
        response_status: 201,
        response_body: {
          ok: true,
          request_id: "legacy-request",
          data: { refresh_token: "synthetic-legacy-refresh-token", legacy: true },
        } as never,
        expires_at: new Date(Date.now() + 60_000),
      },
    });
    const legacyReplay = await publicJson("/api/v1/activations", {
      body: { license_key: "legacy-response-compatibility" },
      idempotencyKey: legacyKey,
    });
    expect(legacyReplay.status).toBe(201);
    expect(legacyReplay.headers.get("x-idempotent-replay")).toBe("true");
    expect(legacyReplay.json.data).toEqual({
      refresh_token: "synthetic-legacy-refresh-token",
      legacy: true,
    });

    const idleLegacyKey = `it-idle-legacy-${randomUUID()}`;
    temporaryIdempotencyKeys.push(idleLegacyKey);
    await prisma!.idempotency_records.create({
      data: {
        organization_id: product.organization_id,
        product_id: productId,
        scope: "activations",
        idempotency_key: idleLegacyKey,
        request_hash: toPrismaBytes(sha256("idle legacy request")),
        response_status: 201,
        response_body: { refresh_token: "synthetic-idle-legacy-token" } as never,
        expires_at: new Date(Date.now() - 1_000),
      },
    });
    await pruneExpiredIdempotencyRecords();
    expect(
      await prisma!.idempotency_records.findUnique({
        where: {
          product_id_scope_idempotency_key: {
            product_id: productId,
            scope: "activations",
            idempotency_key: idleLegacyKey,
          },
        },
      }),
    ).toBeNull();
  });

  it("原子占位并发同键请求，并限制键长度至数据库列宽", async () => {
    const context = await desktopContext(owner);
    const issued = await issueLicense(owner, context, { maxDevices: 2 });
    const prepared = await prepareActivation(issued.licenseKey, "idempotency-race");
    const concurrentKey = "it-same-key-" + randomUUID();
    temporaryIdempotencyKeys.push(concurrentKey);

    const concurrent = await Promise.all([
      publicJson("/api/v1/activations", { body: prepared.body, idempotencyKey: concurrentKey }),
      publicJson("/api/v1/activations", { body: prepared.body, idempotencyKey: concurrentKey }),
    ]);
    const first = concurrent.find((result) => result.status === 201 && !result.headers.has("x-idempotent-replay"));
    expect(first).toBeDefined();

    let replay = concurrent.find((result) => result !== first);
    expect(replay).toBeDefined();
    if (replay!.status === 409) {
      expect(replay!.json.code).toBe("IDEMPOTENCY_CONFLICT");
      expect(replay!.headers.get("retry-after")).toBe("1");
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      replay = await publicJson("/api/v1/activations", {
        body: prepared.body,
        idempotencyKey: concurrentKey,
      });
    }
    expect(replay!.status).toBe(201);
    expect(replay!.headers.get("x-idempotent-replay")).toBe("true");

    const detail = await adminJson<{
      license: { activeDevices: number; activationCount: number };
    }>(owner, "/api/v1/admin/licenses/" + issued.id);
    expect(detail.status).toBe(200);
    expect(detail.json.data!.license.activeDevices).toBe(1);
    expect(detail.json.data!.license.activationCount).toBe(1);

    const prefix = "it-maximum-" + randomUUID();
    const maxLengthKey = prefix + "k".repeat(120 - prefix.length);
    const tooLongKey = maxLengthKey + "x";
    temporaryIdempotencyKeys.push(maxLengthKey);
    const boundaryLicense = await issueLicense(owner, context, { maxDevices: 1 });
    const boundaryActivation = await prepareActivation(boundaryLicense.licenseKey, "idempotency-key-boundary");
    const accepted = await publicJson("/api/v1/activations", {
      body: boundaryActivation.body,
      idempotencyKey: maxLengthKey,
    });
    expect(accepted.status).toBe(201);
    const rejected = await publicJson("/api/v1/activations", {
      body: boundaryActivation.body,
      idempotencyKey: tooLongKey,
    });
    expect(rejected.status).toBe(400);
    expect(rejected.json.code).toBe("INVALID_REQUEST");
    expect(
      await prisma!.idempotency_records.findUnique({
        where: {
          product_id_scope_idempotency_key: {
            product_id: productId,
            scope: "activations",
            idempotency_key: tooLongKey,
          },
        },
      }),
    ).toBeNull();
  });
});
