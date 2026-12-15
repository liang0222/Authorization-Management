import { generateKeyPairSync } from "node:crypto";
import { lookup } from "node:dns/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { PrismaClient } from "@/generated/prisma/client";
import { adminJson, login, type Session } from "./support";

/** 真实 HTTP + PG：不替换权限、凭证解密、DNS 或适配器。只在独立临时库运行。 */
describe("备份连接层安全回归", () => {
  let prisma: PrismaClient;
  let owner: Session;
  let server: Server;
  let port: number;
  let privateKey: string;
  const bodies = new Map<string, Buffer>();
  const requests: Array<{ method: string; path: string }> = [];
  let redirectHits = 0;
  let internalHits = 0;
  const suffix = Date.now().toString(36);
  let targetNumber = 0;

  beforeAll(async () => {
    const dbUrl = new URL(process.env.LICENSE_DB_URL ?? "postgresql://invalid/invalid");
    const base = new URL(process.env.TEST_BASE_URL ?? "http://invalid");
    if (!dbUrl.pathname.includes("licensing_stage5") || !["127.0.0.1", "localhost"].includes(dbUrl.hostname) ||
        !["127.0.0.1", "localhost"].includes(base.hostname) || ["3100", "3101"].includes(base.port)) {
      throw new Error("安全回归只允许独立本机阶段5临时库和专用测试端口");
    }
    ({ prisma } = await import("@/lib/db"));
    owner = await login("owner@example.invalid", "DEMO_ONLY_NotForProd_2026");
    privateKey = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    // 真实 DNS 预条件。若环境不能解析则失败，不能退回 mock 或跳过。
    const addresses = await lookup("localtest.me", { all: true });
    expect(addresses.length).toBeGreaterThan(0);
    expect(addresses.every(({ address }) => address === "127.0.0.1" || address === "::1")).toBe(true);
    console.log(`[backup-transport] DNS localtest.me -> ${addresses.map(({ address }) => address).join(",")}`);

    server = createServer(async (req, res) => {
      const path = new URL(req.url ?? "/", "http://fixture").pathname;
      const method = req.method ?? "GET";
      requests.push({ method, path });
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      if (path === "/internal") {
        internalHits += 1;
        res.writeHead(200).end("must not be reached");
      } else if (path.startsWith("/redirect/")) {
        redirectHits += 1;
        res.writeHead(302, { location: `http://127.0.0.1:${port}/internal` }).end();
      } else if (method === "PUT") {
        bodies.set(path, Buffer.concat(chunks));
        res.writeHead(201).end();
      } else if (method === "GET") {
        const body = bodies.get(path);
        res.writeHead(body ? 200 : 404, { "content-type": "application/octet-stream" }).end(body);
      } else if (method === "DELETE") {
        bodies.delete(path);
        res.writeHead(204).end();
      } else if (method === "PROPFIND") {
        res.writeHead(207, { "content-type": "application/xml" }).end("<multistatus/>");
      } else {
        res.writeHead(method === "MKCOL" ? 201 : 200).end();
      }
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await prisma?.$disconnect();
  });

  function target(provider: "webdav" | "s3" | "sftp", endpoint: string) {
    const common = { name: `transport-${provider}-${suffix}-${++targetNumber}`, providerType: provider, endpointUrl: endpoint, tlsVerify: false, rootPath: "safe-root" };
    if (provider === "s3") return { ...common, bucket: "stage5-bucket", region: "us-east-1", authMethod: "access_key", credential: { kind: "access_key", accessKeyId: "AKIASTAGE5", secretAccessKey: "stage5-transport-secret" } };
    if (provider === "sftp") return { ...common, authMethod: "ssh_key", credential: { kind: "ssh_key", username: "stage5", privateKey, hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFN0YWdlNVJlZ3Jlc3Npb25GaXh0dXJlS2V5MDAwMDA=" } };
    return { ...common, authMethod: "username_password", credential: { kind: "username_password", username: "stage5", password: "stage5-transport-secret" } };
  }

  async function create(provider: "webdav" | "s3" | "sftp", endpoint: string) {
    const result = await adminJson<{ id: string }>(owner, "/api/v1/admin/backups/destinations", { method: "POST", body: JSON.stringify(target(provider, endpoint)) });
    expect(result.status, JSON.stringify(result.json)).toBe(201);
    return result.json.data!.id;
  }

  it.each(["webdav", "s3", "sftp"] as const)("%s：公网形式域名解析到回环时，连接测试拒绝且记录失败", async (provider) => {
    const endpoint = `${provider === "sftp" ? "sftp" : "http"}://localtest.me:${port}/dav`;
    const id = await create(provider, endpoint);
    const before = requests.length;
    const result = await adminJson<{ passed: boolean; errorMessage: string; steps: Array<{ ok: boolean; detail?: string }> }>(owner, `/api/v1/admin/backups/destinations/${id}/test`, { method: "POST", body: "{}" });
    console.log(`[backup-transport] ${provider} DNS 私网 -> HTTP ${result.status}, passed=${result.json.data?.passed}, ${result.json.data?.errorMessage}`);
    expect(result.status).toBe(200); // 连接测试 API 以 data.passed 表达失败。
    expect(result.json.data!.passed).toBe(false);
    expect(result.json.data!.errorMessage).toMatch(/SSRF|非公网|内网/);
    expect(requests.length).toBe(before);
    const stored = await prisma.backup_storage_destinations.findUniqueOrThrow({ where: { id } });
    expect(stored.last_test_status).toBe("failed");
    expect(stored.last_test_error).toMatch(/SSRF|非公网|内网/);
  });

  it.each(["webdav", "s3"] as const)("%s：302 指向内网时不跟随，也不把连接测试误报为通过", async (provider) => {
    const id = await create(provider, `http://127.0.0.1:${port}/redirect/${provider}`);
    redirectHits = 0;
    internalHits = 0;
    const result = await adminJson<{ passed: boolean; errorMessage: string }>(owner, `/api/v1/admin/backups/destinations/${id}/test`, { method: "POST", body: "{}" });
    console.log(`[backup-transport] ${provider} redirect -> HTTP ${result.status}, passed=${result.json.data?.passed}, upstream=302, redirectHits=${redirectHits}, internalHits=${internalHits}`);
    expect(result.status).toBe(200);
    expect(result.json.data!.passed).toBe(false);
    expect(result.json.data!.errorMessage).toContain("302");
    expect(redirectHits).toBe(1);
    expect(internalHits).toBe(0);
    expect((await prisma.backup_storage_destinations.findUniqueOrThrow({ where: { id } })).last_test_status).toBe("failed");
  });

  it.each(["webdav", "s3"] as const)("%s：正常端点连接测试通过，真实二进制字节可往返并删除", async (provider) => {
    const id = await create(provider, `http://127.0.0.1:${port}/bytes/${provider}`);
    const result = await adminJson<{ passed: boolean; steps: Array<{ ok: boolean }> }>(owner, `/api/v1/admin/backups/destinations/${id}/test`, { method: "POST", body: "{}" });
    expect(result.status).toBe(200);
    expect(result.json.data!.passed, JSON.stringify(result.json)).toBe(true);
    expect(result.json.data!.steps.every((step) => step.ok)).toBe(true);
    const row = await prisma.backup_storage_destinations.findUniqueOrThrow({ where: { id } });
    const { createAdapter } = await import("@/lib/services/backup/factory");
    const adapter = await createAdapter(row, row.organization_id);
    const bytes = Buffer.from(Array.from({ length: 4096 }, (_, index) => index % 256));
    const path = "binary/all-bytes.zmbk";
    await adapter.put(path, bytes);
    const downloaded = await adapter.get(path);
    expect(downloaded.body.equals(bytes)).toBe(true);
    await adapter.remove(path);
    expect([...bodies.keys()].some((key) => key.endsWith("all-bytes.zmbk"))).toBe(false);
    console.log(`[backup-transport] ${provider} positive -> HTTP ${result.status}, passed=true, binary=${downloaded.body.length}, deleted=true`);
  });

  it.each(["webdav", "s3"] as const)("%s：sandbox 公网 HTTP 可创建/更新，私网仍拒绝且不改库", async (provider) => {
    const id = await create(provider, "http://example.com/backup-one");
    const patch = await adminJson(owner, `/api/v1/admin/backups/destinations/${id}`, { method: "PATCH", body: JSON.stringify({ endpointUrl: "http://example.org/backup-two", tlsVerify: false }) });
    expect(patch.status, JSON.stringify(patch.json)).toBe(200);
    const before = await prisma.backup_storage_destinations.findUniqueOrThrow({ where: { id } });
    expect(before.endpoint_url).toBe("http://example.org/backup-two");
    const rejected = await adminJson(owner, `/api/v1/admin/backups/destinations/${id}`, { method: "PATCH", body: JSON.stringify({ endpointUrl: "http://169.254.169.254/", tlsVerify: false }) });
    console.log(`[backup-transport] ${provider} sandbox HTTP POST=201 PATCH=${patch.status}; metadata PATCH=${rejected.status} ${rejected.json.code}`);
    expect(rejected.status).toBe(400);
    expect(rejected.json.code).toBe("INVALID_REQUEST");
    const after = await prisma.backup_storage_destinations.findUniqueOrThrow({ where: { id } });
    expect(after.endpoint_url).toBe(before.endpoint_url);
    expect(after.updated_at).toEqual(before.updated_at);
  });
});
