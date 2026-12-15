import type { LookupAddress, LookupOptions } from "node:dns";
import type { ConnectConfig } from "ssh2";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { SftpAdapter } from "@/lib/services/backup/adapters/sftp";

const doubles = vi.hoisted(() => ({
  lookup: vi.fn(),
  connect: vi.fn(),
  readFile: vi.fn(),
  unlink: vi.fn(),
  end: vi.fn(),
  presentedHostKey: Buffer.from("accepted-server-key"),
}));

vi.mock("node:dns", () => ({ lookup: doubles.lookup }));
vi.mock("ssh2", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    Client: class extends EventEmitter {
      connect(options: ConnectConfig) {
        doubles.connect(options);
        queueMicrotask(() => {
          // ssh2 这个底层替身实际执行适配器传入的 verifier，不能直接假定认证通过。
          const verify = options.hostVerifier as ((key: Buffer) => boolean) | undefined;
          if (typeof verify !== "function" || !verify(doubles.presentedHostKey)) {
            this.emit("error", new Error("Host denied (verification failed)"));
          } else {
            this.emit("ready");
          }
        });
        return this;
      }

      sftp(callback: (error: Error | null, sftp: {
        readFile: typeof doubles.readFile;
        unlink: typeof doubles.unlink;
      }) => void) {
        callback(null, { readFile: doubles.readFile, unlink: doubles.unlink });
      }

      end() {
        doubles.end();
        return this;
      }
    },
  };
});

const PUBLIC_ADDRESS = "8.8.8.8";
const HOST = "sftp.backups.example.com";
const HOST_KEY = Buffer.from("accepted-server-key");
const PAYLOAD = Buffer.from([0, 1, 2, 255]);
type DnsCallback = (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void;

function adapter(overrides: Partial<ConstructorParameters<typeof SftpAdapter>[0]> = {}) {
  return new SftpAdapter({
    host: HOST,
    port: 2222,
    username: "backup-user",
    password: "unit-only-password",
    hostKey: `ssh-ed25519 ${HOST_KEY.toString("base64")} unit-test`,
    prefix: "backups",
    ...overrides,
  });
}

beforeEach(() => {
  doubles.lookup.mockReset();
  doubles.connect.mockReset();
  doubles.readFile.mockReset();
  doubles.unlink.mockReset();
  doubles.end.mockReset();
  doubles.presentedHostKey = HOST_KEY;
  doubles.lookup.mockImplementation((_host: string, _options: LookupOptions, callback: DnsCallback) => {
    callback(null, [{ address: PUBLIC_ADDRESS, family: 4 }]);
  });
  doubles.readFile.mockImplementation((_path: string, callback: (error: Error | null, body: Buffer) => void) => {
    callback(null, PAYLOAD);
  });
  doubles.unlink.mockImplementation((_path: string, callback: (error: Error | null) => void) => callback(null));
});

describe("SFTP 连接绑定已检查 IP，并保留 host key 验证", () => {
  it("GET 只解析一次并把受检 IP 交给 ssh2，仍校验配置的主机公钥", async () => {
    doubles.lookup
      .mockImplementationOnce((_host: string, _options: LookupOptions, callback: DnsCallback) => {
        callback(null, [{ address: PUBLIC_ADDRESS, family: 4 }]);
      })
      .mockImplementation((_host: string, _options: LookupOptions, callback: DnsCallback) => {
        callback(null, [{ address: "127.0.0.1", family: 4 }]);
      });

    const result = await adapter().get("snapshot.zmbk");
    expect(result.body).toEqual(PAYLOAD);
    expect(doubles.lookup).toHaveBeenCalledTimes(1);
    expect(doubles.lookup).toHaveBeenCalledWith(HOST, expect.objectContaining({ all: true }), expect.any(Function));
    expect(doubles.connect).toHaveBeenCalledTimes(1);
    expect(doubles.connect).toHaveBeenCalledWith(expect.objectContaining({
      host: PUBLIC_ADDRESS,
      port: 2222,
      username: "backup-user",
      password: "unit-only-password",
      hostVerifier: expect.any(Function),
    }));
    expect(doubles.readFile).toHaveBeenCalledWith("/backups/snapshot.zmbk", expect.any(Function));
    expect(doubles.end).toHaveBeenCalledTimes(1);
  });

  it("DELETE 同样只能把受检 IP 交给 ssh2，不把原域名交回底层重解析", async () => {
    await adapter().remove("snapshot.zmbk");
    expect(doubles.lookup).toHaveBeenCalledTimes(1);
    expect(doubles.connect).toHaveBeenCalledWith(expect.objectContaining({ host: PUBLIC_ADDRESS }));
    expect(doubles.unlink).toHaveBeenCalledWith("/backups/snapshot.zmbk", expect.any(Function));
    expect(doubles.end).toHaveBeenCalledTimes(1);
  });

  it("主机公钥不匹配时拒绝，不能因 IP 已校验而跳过 hostVerifier", async () => {
    doubles.presentedHostKey = Buffer.from("different-server-key");
    await expect(adapter().get("snapshot.zmbk")).rejects.toMatchObject({ code: "SFTP_CONNECT_FAILED" });
    expect(doubles.connect).toHaveBeenCalledWith(expect.objectContaining({ host: PUBLIC_ADDRESS, hostVerifier: expect.any(Function) }));
    expect(doubles.readFile).not.toHaveBeenCalled();
    expect(doubles.unlink).not.toHaveBeenCalled();
  });

  it("公网/私网混合 DNS 整次拒绝，不能创建 ssh2 连接", async () => {
    doubles.lookup.mockImplementation((_host: string, _options: LookupOptions, callback: DnsCallback) => {
      callback(null, [{ address: PUBLIC_ADDRESS, family: 4 }, { address: "10.0.0.9", family: 4 }]);
    });
    await expect(adapter().get("snapshot.zmbk")).rejects.toThrow();
    expect(doubles.lookup).toHaveBeenCalledTimes(1);
    expect(doubles.connect).not.toHaveBeenCalled();
    expect(doubles.readFile).not.toHaveBeenCalled();
  });

  it("IPv6 公网 DNS 结果按 IP 直连，hostVerifier 仍参与连接", async () => {
    doubles.lookup.mockImplementation((_host: string, _options: LookupOptions, callback: DnsCallback) => {
      callback(null, [{ address: "2606:4700::1111", family: 6 }]);
    });
    await expect(adapter().get("snapshot.zmbk")).resolves.toMatchObject({ body: PAYLOAD });
    expect(doubles.lookup).toHaveBeenCalledTimes(1);
    expect(doubles.connect).toHaveBeenCalledWith(expect.objectContaining({ host: "2606:4700::1111", hostVerifier: expect.any(Function) }));
  });

  it("缺失 host key 时不允许建立连接", async () => {
    await expect(adapter({ hostKey: "" }).get("snapshot.zmbk")).rejects.toMatchObject({ code: "SFTP_HOST_KEY_REQUIRED" });
    expect(doubles.connect).not.toHaveBeenCalled();
    expect(doubles.readFile).not.toHaveBeenCalled();
  });
});
