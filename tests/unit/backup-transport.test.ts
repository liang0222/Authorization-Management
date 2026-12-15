import type { LookupAddress, LookupOptions } from "node:dns";
import { EventEmitter } from "node:events";
import type { RequestOptions } from "node:http";
import { isIP } from "node:net";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { S3Adapter } from "@/lib/services/backup/adapters/s3";
import { WebDavAdapter } from "@/lib/services/backup/adapters/webdav";

const network = vi.hoisted(() => ({
  lookup: vi.fn(),
  fetch: vi.fn(),
  httpRequest: vi.fn(),
  httpsRequest: vi.fn(),
}));
vi.mock("node:dns", () => ({ lookup: network.lookup }));
vi.mock("node:http", () => ({ request: network.httpRequest }));
vi.mock("node:https", () => ({ request: network.httpsRequest }));

// 这些是 node:http(s) 底层 unit 替身：执行业务传入的 lookup，记录连接参数，
// 再交回模拟 IncomingMessage；不替换适配器、安全检查或业务 helper，也不发真实 HTTP。
interface WireOptions extends RequestOptions {
  servername?: string;
  rejectUnauthorized?: boolean;
}
interface Reply {
  status: number;
  headers?: Record<string, string>;
  body?: Buffer;
}
interface RequestRecord {
  protocol: "http:" | "https:";
  options: WireOptions;
  body: Buffer;
  connectedAddress?: string;
}
type DnsCallback = (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void;
type SocketLookup = (
  hostname: string,
  options: LookupOptions,
  callback: (error: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
) => void;
type Incoming = PassThrough & { statusCode: number; headers: Record<string, string> };
interface FakeRequest extends EventEmitter {
  write(chunk: Buffer | Uint8Array | string): boolean;
  end(chunk?: Buffer | Uint8Array | string): FakeRequest;
  destroy(error?: Error): FakeRequest;
  setTimeout(timeout: number, callback?: () => void): FakeRequest;
}

const replies: Reply[] = [];
const requests: RequestRecord[] = [];
const PUBLIC_IP = "8.8.8.8";
const PAYLOAD = Buffer.from([0, 1, 2, 127, 128, 255]);
const REDIRECTS = [301, 302, 303, 307, 308];
const PROVIDERS = ["s3", "webdav"] as const;
type Provider = (typeof PROVIDERS)[number];

function makeAdapter(provider: Provider, endpoint = `https://${provider}.backups.example.com`, allowInsecureHttp = false) {
  if (provider === "s3") {
    return new S3Adapter({
      endpoint,
      region: "us-east-1",
      bucket: "unit-backups",
      accessKeyId: "unit-access-key",
      secretAccessKey: "unit-secret-key",
      forcePathStyle: true,
      tlsVerify: true,
      allowInsecureHttp,
    });
  }
  return new WebDavAdapter({ endpoint, username: "unit-user", password: "unit-password", prefix: "backups", allowInsecureHttp });
}

function requestDouble(protocol: RequestRecord["protocol"]) {
  return (options: WireOptions, onResponse: (response: Incoming) => void) => {
    const record: RequestRecord = { protocol, options, body: Buffer.alloc(0) };
    requests.push(record);
    const req = new EventEmitter() as FakeRequest;
    req.write = (chunk) => {
      const bytes = typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk);
      record.body = Buffer.concat([record.body, bytes]);
      return true;
    };
    req.destroy = (error) => {
      if (error) queueMicrotask(() => req.emit("error", error));
      return req;
    };
    req.setTimeout = (_timeout, callback) => {
      if (callback) req.once("timeout", callback);
      return req;
    };
    req.end = (chunk) => {
      if (chunk !== undefined) req.write(chunk);
      queueMicrotask(() => {
        const hostname = String(options.hostname ?? options.host ?? "");
        const connected = (error: NodeJS.ErrnoException | null, address: string | LookupAddress[]) => {
          if (error) {
            req.emit("error", error);
            return;
          }
          record.connectedAddress = typeof address === "string" ? address : address[0]?.address;
          const reply = replies.shift();
          if (!reply) {
            req.emit("error", new Error("Unit HTTP double has no queued response"));
            return;
          }
          const response = Object.assign(new PassThrough(), {
            statusCode: reply.status,
            headers: reply.headers ?? {},
          });
          onResponse(response);
          response.end(reply.body ?? Buffer.alloc(0));
        };
        if (isIP(hostname)) {
          connected(null, hostname);
        } else if (typeof options.lookup === "function") {
          (options.lookup as SocketLookup)(hostname, {}, connected);
        } else {
          // 与真实 Node 默认行为一致：未绑定 lookup 就会在建连时重新解析域名。
          network.lookup(hostname, { all: true }, (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => {
            connected(error, addresses);
          });
        }
      });
      return req;
    };
    return req;
  };
}

beforeEach(() => {
  replies.length = 0;
  requests.length = 0;
  network.lookup.mockReset();
  network.fetch.mockReset().mockRejectedValue(new Error("Unit test forbids unbound global fetch"));
  vi.stubGlobal("fetch", network.fetch);
  network.httpRequest.mockReset().mockImplementation(requestDouble("http:"));
  network.httpsRequest.mockReset().mockImplementation(requestDouble("https:"));
  network.lookup.mockImplementation((_host: string, _options: LookupOptions, callback: DnsCallback) => {
    callback(null, [{ address: PUBLIC_IP, family: 4 }]);
  });
});

afterEach(() => {
  try {
    expect(network.fetch).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

describe.each(PROVIDERS)("%s 连接参数与 DNS 绑定（底层 mock unit）", (provider) => {
  it("GET 使用传给 socket 的安全 lookup，同一次结果建连并保留 TLS 原 hostname", async () => {
    const hostname = `${provider}.backups.example.com`;
    network.lookup
      .mockImplementationOnce((_host: string, _options: LookupOptions, callback: DnsCallback) => {
        callback(null, [{ address: PUBLIC_IP, family: 4 }]);
      })
      .mockImplementation((_host: string, _options: LookupOptions, callback: DnsCallback) => {
        callback(null, [{ address: "127.0.0.1", family: 4 }]);
      });
    replies.push({ status: 200, headers: { etag: '"unit-etag"' }, body: PAYLOAD });

    const result = await makeAdapter(provider).get("snapshot.zmbk");
    expect(result.body).toEqual(PAYLOAD);
    expect(result.remoteChecksum).toBe('"unit-etag"');
    expect(network.lookup).toHaveBeenCalledTimes(1);
    expect(network.lookup).toHaveBeenCalledWith(hostname, expect.objectContaining({ all: true }), expect.any(Function));
    expect(requests).toHaveLength(1);
    expect(requests[0].connectedAddress).toBe(PUBLIC_IP);
    expect(requests[0].protocol).toBe("https:");
    expect(requests[0].options).toMatchObject({
      hostname,
      method: "GET",
      lookup: expect.any(Function),
      agent: false,
      rejectUnauthorized: true,
    });
    // 显式 SNI 必须是域名；省略时 Node 从保留的 hostname 推导，不能写成受检 IP。
    expect(requests[0].options.servername ?? requests[0].options.hostname).toBe(hostname);
    expect(requests[0].options.headers).toMatchObject(provider === "s3"
      ? { host: hostname, authorization: expect.stringMatching(/^AWS4-HMAC-SHA256 /) }
      : { authorization: `Basic ${Buffer.from("unit-user:unit-password").toString("base64")}` });
  });

  it("默认备份适配器不接受公网明文 HTTP，不能隐式扩大 helper 的协议策略", async () => {
    await expect((async () => makeAdapter(provider, `http://${provider}.backups.example.com`).get("snapshot.zmbk"))()).rejects.toMatchObject({
      code: provider === "s3" ? "BACKUP_UNSAFE_ENDPOINT" : "INSECURE_WEBDAV",
    });
    expect(requests).toHaveLength(0);
    expect(network.lookup).not.toHaveBeenCalled();
  });

  it("显式备份明文确认走 HTTP request，仍用同次安全 DNS 结果建连", async () => {
    replies.push({ status: 200, body: PAYLOAD });
    await expect(makeAdapter(provider, `http://${provider}.backups.example.com`, true).get("snapshot.zmbk")).resolves.toMatchObject({ body: PAYLOAD });
    expect(network.lookup).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(1);
    expect(requests[0].protocol).toBe("http:");
    expect(requests[0].options).toMatchObject({ hostname: `${provider}.backups.example.com`, lookup: expect.any(Function), agent: false });
    expect(requests[0].connectedAddress).toBe(PUBLIC_IP);
  });

  it("混合公网/私网 DNS 在连接阶段失败，不把响应体当作下载成功", async () => {
    network.lookup.mockImplementation((_host: string, _options: LookupOptions, callback: DnsCallback) => {
      callback(null, [{ address: PUBLIC_IP, family: 4 }, { address: "169.254.169.254", family: 4 }]);
    });
    replies.push({ status: 200, body: PAYLOAD });
    await expect(makeAdapter(provider).get("snapshot.zmbk")).rejects.toMatchObject({ code: "EACCES" });
    expect(network.lookup).toHaveBeenCalledTimes(1);
    expect(requests.every((request) => request.connectedAddress === undefined)).toBe(true);
    expect(replies).toHaveLength(1);
  });

  it("HTTPS DELETE 同样绑定安全 lookup，不能再交给默认 DNS", async () => {
    replies.push({ status: 204 });
    await expect(makeAdapter(provider).remove("snapshot.zmbk")).resolves.toBeUndefined();
    expect(network.lookup).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(1);
    expect(requests[0].options).toMatchObject({ method: "DELETE", lookup: expect.any(Function), agent: false });
    expect(requests[0].connectedAddress).toBe(PUBLIC_IP);
  });
});

describe.each(PROVIDERS)("%s GET/DELETE 不接受 3xx（底层 mock unit）", (provider) => {
  it.each(REDIRECTS)("GET 的 HTTP %i 必须拒绝且不能 follow Location", async (status) => {
    replies.push({ status, headers: { location: "https://elsewhere.example.com/stolen.zmbk" }, body: PAYLOAD });
    await expect(makeAdapter(provider).get("snapshot.zmbk")).rejects.toMatchObject({
      code: provider === "s3" ? `S3_GET_${status}` : `WEBDAV_GET_${status}`,
    });
    expect(requests).toHaveLength(1);
    expect(network.lookup).toHaveBeenCalledTimes(1);
    expect(requests[0].options.hostname).toBe(`${provider}.backups.example.com`);
  });

  it.each(REDIRECTS)("DELETE 的 HTTP %i 必须拒绝且不能 follow Location", async (status) => {
    replies.push({ status, headers: { location: "https://elsewhere.example.com/stolen.zmbk" } });
    await expect(makeAdapter(provider).remove("snapshot.zmbk")).rejects.toMatchObject({
      code: provider === "s3" ? `S3_DELETE_${status}` : `WEBDAV_DELETE_${status}`,
    });
    expect(requests).toHaveLength(1);
    expect(network.lookup).toHaveBeenCalledTimes(1);
    expect(requests[0].options.method).toBe("DELETE");
  });
});

describe("WebDAV 仅允许 MKCOL 的同源精确尾斜杠例外（底层 mock unit）", () => {
  it.each([301, 308])("MKCOL HTTP %i 的精确尾斜杠不 follow，仍可继续 PUT", async (status) => {
    replies.push(
      { status, headers: { location: "/backups/daily/" } },
      { status: 201 },
    );
    await expect(makeAdapter("webdav").put("daily/snapshot.zmbk", PAYLOAD)).resolves.toMatchObject({ sizeBytes: PAYLOAD.length });
    expect(requests.map((request) => request.options.method)).toEqual(["MKCOL", "PUT"]);
    expect(requests.map((request) => request.options.path)).toEqual(["/backups/daily", "/backups/daily/snapshot.zmbk"]);
    expect(requests[1].body).toEqual(PAYLOAD);
  });

  it.each([
    "https://attacker.example.com/backups/daily/",
    "/backups/other/",
    "/backups/daily",
    "/backups/daily//",
    "/backups/daily/?token=changed",
    "/backups/daily/#fragment",
  ])("MKCOL 的非精确 Location %s 必须拒绝，不发送 PUT", async (location) => {
    replies.push({ status: 301, headers: { location } });
    await expect(makeAdapter("webdav").put("daily/snapshot.zmbk", PAYLOAD)).rejects.toMatchObject({ code: "WEBDAV_MKCOL_FAILED" });
    expect(requests).toHaveLength(1);
    expect(requests[0].options.method).toBe("MKCOL");
  });

  it.each(["GET", "DELETE"] as const)("即使是同源尾斜杠，%s HTTP 301 也不能套用 MKCOL 例外", async (method) => {
    replies.push({ status: 301, headers: { location: "/backups/snapshot.zmbk/" }, body: PAYLOAD });
    const adapter = makeAdapter("webdav");
    await expect(method === "GET" ? adapter.get("snapshot.zmbk") : adapter.remove("snapshot.zmbk")).rejects.toMatchObject({
      code: `WEBDAV_${method}_301`,
    });
    expect(requests).toHaveLength(1);
  });
});
