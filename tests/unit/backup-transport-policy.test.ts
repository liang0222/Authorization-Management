import type { LookupAddress, LookupOptions } from "node:dns";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { checkOutboundUrl, safeLookup } from "@/lib/domain/outbound-url";
import { assertBackupEndpointAllowed } from "@/lib/services/backup/target-guard";
import { evaluateInsecureHttpTarget } from "@/lib/services/backup/insecure-http";

const dns = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock("node:dns", () => ({ lookup: dns.lookup }));

const PROD = { allowHttpLoopback: false };
const BACKUP = { ...PROD, allowHttp: true };
const PROVIDERS = ["s3", "webdav"] as const;
const PUBLIC_V4 = { address: "8.8.8.8", family: 4 };
const PUBLIC_V6 = { address: "2606:4700::1111", family: 6 };

type DnsResultCallback = (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void;
type LookupResult = {
  error: NodeJS.ErrnoException | null;
  address: string | LookupAddress[];
  family?: number;
};

function resolveOnce(hostname: string, options: LookupOptions = {}): Promise<LookupResult> {
  return new Promise((resolve) => {
    safeLookup(PROD)(hostname, options, (error, address, family) => {
      resolve({ error, address, family });
    });
  });
}

function answerWith(addresses: LookupAddress[]): void {
  dns.lookup.mockImplementation((_hostname: string, _options: LookupOptions, callback: DnsResultCallback) => {
    callback(null, addresses);
  });
}

beforeEach(() => {
  dns.lookup.mockReset();
});

describe("备份 HTTP 例外不放宽默认 Webhook 策略", () => {
  it.each([
    { allowHttpLoopback: false, endpointUrl: "http://example.com/hook" },
    { allowHttpLoopback: true, endpointUrl: "http://example.com/hook" },
    { allowHttpLoopback: false, endpointUrl: "http://8.8.8.8/hook" },
    { allowHttpLoopback: true, endpointUrl: "http://8.8.8.8/hook" },
  ])("默认 policy=$allowHttpLoopback 仍拒绝 $endpointUrl", ({ allowHttpLoopback, endpointUrl }) => {
    expect(checkOutboundUrl(endpointUrl, { allowHttpLoopback })).toBe("unsupported_protocol");
  });

  it.each(PROVIDERS)("%s 公网 HTTP 必须显式传 allowHttp 才能通过地址检查", (providerType) => {
    const input = { providerType, endpointUrl: "http://example.com/backups" };
    expect(() => assertBackupEndpointAllowed(input, PROD)).toThrow();
    expect(() => assertBackupEndpointAllowed(input, { ...PROD, allowHttp: false })).toThrow();
    expect(() => assertBackupEndpointAllowed(input, BACKUP)).not.toThrow();
  });

  describe.each(PROVIDERS)("%s 生产明文双确认与 SSRF 地址检查组合", (providerType) => {
    it.each([
      { tlsVerify: false, allowEnvValue: "true", allowed: true },
      { tlsVerify: true, allowEnvValue: "true", allowed: false },
      { tlsVerify: false, allowEnvValue: null, allowed: false },
      { tlsVerify: true, allowEnvValue: null, allowed: false },
    ])("tlsVerify=$tlsVerify env=$allowEnvValue 时 allowed=$allowed", ({ tlsVerify, allowEnvValue, allowed }) => {
      const endpointUrl = "http://example.com/backups";
      expect(() => assertBackupEndpointAllowed({ providerType, endpointUrl }, BACKUP)).not.toThrow();
      const decision = evaluateInsecureHttpTarget({
        deploymentEnv: "production",
        endpointUrl,
        tlsVerify,
        allowEnvValue,
      });
      expect(decision.allowed).toBe(allowed);
      expect(decision.needsAudit).toBe(allowed);
      expect(decision.targetConfirmed).toBe(tlsVerify === false);
      expect(decision.envConfirmed).toBe(allowEnvValue === "true");
      if (!allowed) expect(decision.reason).toContain("双重确认");
    });

    it.each([
      "http://127.0.0.1/backups",
      "http://localhost/backups",
      "http://10.0.0.7/backups",
      "http://169.254.169.254/latest/meta-data",
      "http://[fd00::1]/backups",
      "http://metadata/backups",
    ])("双确认不能让危险端点 %s 绕过地址检查", (endpointUrl) => {
      const plaintext = evaluateInsecureHttpTarget({
        deploymentEnv: "production",
        endpointUrl,
        tlsVerify: false,
        allowEnvValue: "true",
      });
      expect(plaintext.allowed).toBe(true);
      expect(() => assertBackupEndpointAllowed({ providerType, endpointUrl }, BACKUP)).toThrow();
    });
  });
});

describe("safeLookup 校验一次 DNS 响应里的全部地址", () => {
  it.each([
    { name: "公网在前、私网在后", addresses: [PUBLIC_V4, { address: "10.0.0.7", family: 4 }] },
    { name: "私网在前、公网在后", addresses: [{ address: "192.168.0.7", family: 4 }, PUBLIC_V4] },
    { name: "公网 IPv4 与 IPv6 ULA 混合", addresses: [PUBLIC_V4, { address: "fd00::7", family: 6 }] },
    { name: "公网 IPv6 与元数据 IPv4 混合", addresses: [PUBLIC_V6, { address: "169.254.169.254", family: 4 }] },
    { name: "IPv4-mapped 回环", addresses: [PUBLIC_V6, { address: "::ffff:127.0.0.1", family: 6 }] },
    { name: "NAT64 回环", addresses: [PUBLIC_V4, { address: "64:ff9b::7f00:1", family: 6 }] },
  ])("$name 必须整次拒绝", async ({ addresses }) => {
    answerWith(addresses);
    const result = await resolveOnce("backup.example.com", { all: true });
    expect(result.error).toMatchObject({ code: "EACCES" });
    expect(result.address).toBe("");
    expect(dns.lookup).toHaveBeenCalledTimes(1);
    expect(dns.lookup).toHaveBeenCalledWith("backup.example.com", expect.objectContaining({ all: true }), expect.any(Function));
  });

  it("开发环境回环例外不能让普通公网域名解析到私网", async () => {
    answerWith([PUBLIC_V4, { address: "10.0.0.7", family: 4 }]);
    const result = await new Promise<LookupResult>((resolve) => {
      safeLookup({ allowHttpLoopback: true })("backup.example.com", { all: true }, (error, address, family) => {
        resolve({ error, address, family });
      });
    });
    expect(result.error).toMatchObject({ code: "EACCES" });
    expect(dns.lookup).toHaveBeenCalledTimes(1);
  });

  it("options.all=true 返回本次已检查的完整公网列表，不能再次查询", async () => {
    const addresses = [PUBLIC_V6, PUBLIC_V4];
    dns.lookup
      .mockImplementationOnce((_host: string, _options: LookupOptions, callback: DnsResultCallback) => callback(null, addresses))
      .mockImplementation((_host: string, _options: LookupOptions, callback: DnsResultCallback) => {
        callback(null, [{ address: "127.0.0.1", family: 4 }]);
      });
    const result = await resolveOnce("backup.example.com", { all: true });
    expect(result.error).toBeNull();
    expect(result.address).toEqual(addresses);
    expect(dns.lookup).toHaveBeenCalledTimes(1);
  });

  it("options.all=false 只向 socket 返回同次已检查列表中的第一个 IP", async () => {
    answerWith([PUBLIC_V6, PUBLIC_V4]);
    const result = await resolveOnce("backup.example.com", {});
    expect(result).toEqual({ error: null, address: PUBLIC_V6.address, family: PUBLIC_V6.family });
    expect(dns.lookup).toHaveBeenCalledTimes(1);
    expect(dns.lookup).toHaveBeenCalledWith("backup.example.com", expect.objectContaining({ all: true, family: 0 }), expect.any(Function));
  });

  it("请求 family6 也先检查同次全部公网结果，再只把 IPv6 返回 socket", async () => {
    answerWith([PUBLIC_V4, PUBLIC_V6]);
    const result = await resolveOnce("backup.example.com", { family: 6, all: true });
    expect(result.error).toBeNull();
    expect(result.address).toEqual([PUBLIC_V6]);
    expect(dns.lookup).toHaveBeenCalledTimes(1);
    expect(dns.lookup).toHaveBeenCalledWith("backup.example.com", expect.objectContaining({ all: true, family: 0 }), expect.any(Function));
  });

  it("请求 family6 时也不能漏掉同次 DNS 结果中的私网 IPv4", async () => {
    answerWith([PUBLIC_V6, { address: "10.0.0.7", family: 4 }]);
    const result = await resolveOnce("backup.example.com", { family: 6, all: true });
    expect(result.error).toMatchObject({ code: "EACCES" });
    expect(result.address).toBe("");
    expect(dns.lookup).toHaveBeenCalledTimes(1);
    expect(dns.lookup).toHaveBeenCalledWith("backup.example.com", expect.objectContaining({ all: true, family: 0 }), expect.any(Function));
  });

  it("DNS 错误原样交回且不返回任何可连接地址", async () => {
    const error = Object.assign(new Error("DNS temporarily unavailable"), { code: "EAI_AGAIN" });
    dns.lookup.mockImplementation((_host: string, _options: LookupOptions, callback: DnsResultCallback) => callback(error, []));
    const result = await resolveOnce("backup.example.com");
    expect(result.error).toBe(error);
    expect(result.address).toBe("");
    expect(dns.lookup).toHaveBeenCalledTimes(1);
  });

  it("空 DNS 结果按 ENOTFOUND 拒绝", async () => {
    answerWith([]);
    const result = await resolveOnce("backup.example.com");
    expect(result.error).toMatchObject({ code: "ENOTFOUND" });
    expect(result.address).toBe("");
    expect(dns.lookup).toHaveBeenCalledTimes(1);
  });
});
