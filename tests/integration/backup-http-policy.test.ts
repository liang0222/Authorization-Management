import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { adminJson, login, type Session } from "./support";

/** 同一真实 HTTP 测试可在 sandbox、production 无确认、production 双确认三个隔离实例运行。 */
describe("备份明文 HTTP 与 SSRF 联合策略", () => {
  let owner: Session;
  let prisma: PrismaClient;
  const production = process.env.DEPLOYMENT_ENV === "production";
  const envConfirmed = process.env.ALLOW_INSECURE_BACKUP_HTTP === "true";
  const suffix = Date.now().toString(36);
  let targetNumber = 0;

  beforeAll(async () => {
    const db = new URL(process.env.LICENSE_DB_URL ?? "postgresql://invalid/invalid");
    const base = new URL(process.env.TEST_BASE_URL ?? "http://invalid");
    if (!db.pathname.includes("licensing_stage5") || !["127.0.0.1", "localhost"].includes(db.hostname) ||
        !["127.0.0.1", "localhost"].includes(base.hostname) || ["3100", "3101"].includes(base.port)) {
      throw new Error("联合策略回归只允许隔离临时库和专用应用端口");
    }
    ({ prisma } = await import("@/lib/db"));
    owner = await login(process.env.TEST_ADMIN_EMAIL ?? "owner@example.invalid", process.env.TEST_ADMIN_PASSWORD ?? "DEMO_ONLY_NotForProd_2026");
  });
  afterAll(async () => { await prisma?.$disconnect(); });

  it.each(["webdav", "s3"] as const)("%s：公网 HTTP 必须遵循当前环境的双确认，私网始终拒绝", async (provider) => {
    const payload = (endpointUrl: string, tlsVerify: boolean) => ({
      name: `http-policy-${provider}-${suffix}-${++targetNumber}`, providerType: provider, endpointUrl, tlsVerify,
      ...(provider === "s3" ? {
        bucket: "stage5-bucket", region: "us-east-1", authMethod: "access_key",
        credential: { kind: "access_key", accessKeyId: "AKIASTAGE5", secretAccessKey: "stage5-policy-secret" },
      } : {
        authMethod: "username_password", rootPath: "safe-root",
        credential: { kind: "username_password", username: "stage5", password: "stage5-policy-secret" },
      }),
    });
    // DNS 解析到回环的域名仍可入库，但执行时必须拒绝；不向公网发送任何探针。
    const endpoint = "http://localtest.me:9/backup";
    const before = await prisma.backup_storage_destinations.count();
    const unconfirmed = await adminJson<{ id: string }>(owner, "/api/v1/admin/backups/destinations", {
      method: "POST", body: JSON.stringify(payload(endpoint, true)),
    });
    expect(unconfirmed.status, JSON.stringify(unconfirmed.json)).toBe(production ? 400 : 201);
    if (production) expect(unconfirmed.json.code).toBe("INSECURE_HTTP_NOT_CONFIRMED");
    const confirmed = await adminJson<{ id: string }>(owner, "/api/v1/admin/backups/destinations", {
      method: "POST", body: JSON.stringify(payload(endpoint, false)),
    });
    const allowed = !production || envConfirmed;
    expect(confirmed.status, JSON.stringify(confirmed.json)).toBe(allowed ? 201 : 400);
    if (!allowed) {
      expect(confirmed.json.code).toBe("INSECURE_HTTP_NOT_CONFIRMED");
      expect(await prisma.backup_storage_destinations.count()).toBe(before);
    } else {
      const id = confirmed.json.data!.id;
      const tested = await adminJson<{ passed: boolean; errorMessage: string }>(owner, `/api/v1/admin/backups/destinations/${id}/test`, { method: "POST", body: "{}" });
      expect(tested.status).toBe(200);
      expect(tested.json.data!.passed).toBe(false);
      // 证明 factory/传输层也贯通了 HTTP 双确认，并且 DNS SSRF 仍挡在连接前。
      expect(tested.json.data!.errorMessage).toMatch(/SSRF|非公网|内网/);
      const stored = await prisma.backup_storage_destinations.findUniqueOrThrow({ where: { id } });
      const patched = await adminJson(owner, `/api/v1/admin/backups/destinations/${id}`, { method: "PATCH", body: JSON.stringify({ tlsVerify: true }) });
      expect(patched.status).toBe(production ? 400 : 200);
      if (production) {
        expect(patched.json.code).toBe("INSECURE_HTTP_NOT_CONFIRMED");
        expect((await prisma.backup_storage_destinations.findUniqueOrThrow({ where: { id } })).updated_at).toEqual(stored.updated_at);
      }
    }
    const privateTarget = await adminJson(owner, "/api/v1/admin/backups/destinations", { method: "POST", body: JSON.stringify(payload("http://169.254.169.254/backup", false)) });
    expect(privateTarget.status).toBe(400);
    expect(privateTarget.json.code).toBe("INVALID_REQUEST");
    console.log(`[backup-http-policy] ${provider} env=${production ? "production" : "sandbox"} envConfirmed=${envConfirmed}: tlsVerify=true POST=${unconfirmed.status}; tlsVerify=false POST=${confirmed.status}; metadata POST=${privateTarget.status} ${privateTarget.json.code}`);
  });
});
