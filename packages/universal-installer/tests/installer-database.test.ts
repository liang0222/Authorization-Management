import { readFileSync, existsSync } from "node:fs";
import { Client } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  describeTarget,
  DatabaseUrlError,
  ERROR_MAP,
  connectClient,
  closeClient,
  mapError,
  parseDatabaseUrl,
  preparePgDumpConnection,
} from "../lib/installer/database";
import { runCommand, runPgDump } from "../lib/installer/migrations";
import { createLicensingSaasPrismaAdapter, LicensingSaasAdapter } from "../lib/installer/adapters/licensing-saas";
import type { AdapterContext } from "../lib/installer/contract";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("Licensing SaaS Prisma schema adapter", () => {
  it("passes the selected PostgreSQL schema to PrismaPg", async () => {
    const adapter = createLicensingSaasPrismaAdapter("postgresql://u:p@db/app?schema=tenant_a");
    const client = await adapter.connect();

    expect(client.getConnectionInfo().schemaName).toBe("tenant_a");

    await client.dispose();
  });

  it("records installs through a search-path-aware connection for custom schemas", async () => {
    const calls: Array<{ text: string; values?: unknown[] }> = [];
    vi.spyOn(Client.prototype, "connect").mockResolvedValue(undefined);
    vi.spyOn(Client.prototype, "query").mockImplementation((async (...args: unknown[]) => {
      calls.push({ text: String(args[0]), values: args[1] as unknown[] | undefined });
      return { rows: [], rowCount: 1 };
    }) as never);
    vi.spyOn(Client.prototype, "end").mockResolvedValue(undefined);

    const adapter = new LicensingSaasAdapter(process.cwd());
    await adapter.recordInstall(
      { databaseUrl: "postgresql://u:p@db/app?schema=tenant_a" } as AdapterContext,
      {
        projectId: "licensing-saas",
        projectVersion: "1.2.3",
        installerVersion: "2.0.0",
        adapter: "licensing-saas",
        manifestSha256: "abc123",
        attemptId: "attempt-1",
        detail: { source: "test" },
      },
    );

    expect(calls).toHaveLength(2);
    expect(calls[0].text).toContain("set_config('search_path', $1, false)");
    expect(calls[0].values).toEqual(["\"tenant_a\""]);
    expect(calls[1].text).toContain("INSERT INTO installer_records");
    expect(calls[1].text).toContain("ON CONFLICT (project_id) DO UPDATE");
    expect(calls[1].values).toEqual([
      "licensing-saas",
      "1.2.3",
      "2.0.0",
      "licensing-saas",
      "abc123",
      null,
      "attempt-1",
      '{"source":"test"}',
    ]);
  });
});

describe("连接串解析", () => {
  it("标准 postgresql URL", () => {
    const parsed = parseDatabaseUrl("postgresql://licensing:pw@127.0.0.1:55432/licensing?schema=public");
    expect(parsed.scheme).toBe("postgresql");
    expect(parsed.host).toBe("127.0.0.1");
    expect(parsed.port).toBe(55432);
    expect(parsed.database).toBe("licensing");
    expect(parsed.username).toBe("licensing");
    expect(parsed.password).toBe("pw");
    expect(parsed.searchPath).toBe("public");
  });

  it("postgres:// 短写法也接受", () => {
    expect(parseDatabaseUrl("postgres://u:p@db:5432/app").scheme).toBe("postgres");
  });

  it("缺端口时默认 5432", () => {
    expect(parseDatabaseUrl("postgresql://u:p@db/app").port).toBe(5432);
  });

  it("接受方括号形式的 IPv6 地址并正确规范化 pg 连接选项", () => {
    const parsed = parseDatabaseUrl("postgresql://u:p@[::1]:5432/app");
    expect(parsed.host).toBe("::1");
    expect(new URL(parsed.driverUrl).hostname).toBe("[::1]");
    expect(parsed.driverUrl).toContain("@[::1]:5432/");
  });

  it("密码里的特殊字符会被解码", () => {
    const parsed = parseDatabaseUrl("postgresql://u:p%40ss%3Aword@db:5432/app");
    expect(parsed.password).toBe("p@ss:word");
  });

  it("移除 Prisma 参数并保留 PostgreSQL TLS 参数", () => {
    const parsed = parseDatabaseUrl(
      "postgresql://u:p@db/app?schema=tenant_a&connection_limit=8&pool_timeout=10&sslmode=verify-full&sslrootcert=%2Fetc%2Fpostgres%2Fca.pem&sslnegotiation=direct",
    );
    const driverUrl = new URL(parsed.driverUrl);
    expect(driverUrl.searchParams.has("schema")).toBe(false);
    expect(driverUrl.searchParams.has("connection_limit")).toBe(false);
    expect(driverUrl.searchParams.has("pool_timeout")).toBe(false);
    expect(driverUrl.searchParams.get("sslmode")).toBe("verify-full");
    expect(driverUrl.searchParams.get("sslrootcert")).toBe("/etc/postgres/ca.pem");
    expect(driverUrl.searchParams.get("sslnegotiation")).toBe("direct");
    expect(parsed.searchPath).toBe("tenant_a");
  });

  it("将 ssl=false 规范化为 node-postgres 识别的 false", () => {
    const parsed = parseDatabaseUrl("postgresql://u:p@db/app?ssl=false");
    expect(new URL(parsed.driverUrl).searchParams.get("ssl")).toBe("0");
    const client = new Client({ connectionString: parsed.driverUrl }) as Client & {
      connectionParameters: { ssl: unknown };
    };
    expect(client.connectionParameters.ssl).toBe(false);
  });

  it("拒绝 node-postgres 不支持但 pg_dump 会采用的 hostaddr 参数", () => {
    expect(() => parseDatabaseUrl("postgresql://u:p@db/app?hostaddr=203.0.113.5")).toThrow("hostaddr");
    expect(() => parseDatabaseUrl("postgresql://u:p@db/app?service=production")).toThrow("service");
    expect(() => parseDatabaseUrl("postgresql://u:p@db/app?servicefile=%2Ftmp%2Fpg_service.conf")).toThrow("servicefile");
    expect(() => parseDatabaseUrl("postgresql://u:p@db/app?target_session_attrs=read-write")).toThrow("target_session_attrs");
    expect(() => parseDatabaseUrl("postgresql://u:p@db/app?load_balance_hosts=random")).toThrow("load_balance_hosts");
    expect(() => parseDatabaseUrl("postgresql://u:p@db/app?gssencmode=prefer")).toThrow("gssencmode");
    expect(() => parseDatabaseUrl("postgresql://u:p@db/app?channel_binding=require")).toThrow("channel_binding");
    expect(() => parseDatabaseUrl("postgresql://u:p@db/app?passfile=%2Ftmp%2Fpgpass")).toThrow("passfile");
    expect(() => parseDatabaseUrl("postgresql://u:p@db/app?connect_timeout=30")).toThrow("connect_timeout");
    expect(() => parseDatabaseUrl("postgresql://u:p@db/app?dbname=other_db")).toThrow("dbname");
    expect(() => parseDatabaseUrl("postgresql://u:p@host1,host2/app")).toThrow("主机名");
    expect(() => parseDatabaseUrl("postgresql://u:p@db/app?host=host1%2Chost2")).toThrow("主机名");
  });

  it("按 PostgreSQL URL 参数优先级解析凭证和目标", () => {
    const parsed = parseDatabaseUrl(
      "postgresql://userinfo:old%40pass@original:5432/app?user=query-user&password=query%3Apass&host=db.internal&port=5544",
    );
    expect(parsed.username).toBe("query-user");
    expect(parsed.password).toBe("query:pass");
    expect(parsed.host).toBe("db.internal");
    expect(parsed.port).toBe(5544);
    expect(new URL(parsed.driverUrl).hostname).toBe("db.internal");
    expect(new URL(parsed.driverUrl).port).toBe("5544");
  });

  it("拒绝重复连接参数，避免 node-postgres 与 pg_dump 选中不同值", () => {
    expect(() => parseDatabaseUrl("postgresql://u:p@db/app?sslmode=disable&sslmode=require")).toThrow("重复");
    expect(() => parseDatabaseUrl("postgresql://u:p@db/app?Host=other-db")).toThrow("必须使用小写");
  });

  it("明确拒绝当前驱动无法可靠映射的 Prisma sslaccept 参数", () => {
    expect(() => parseDatabaseUrl("postgresql://u:p@db/app?sslaccept=accept_invalid_certs")).toThrow("TLS 参数");
  });

  it("非 postgres 协议直接拒绝", () => {
    for (const url of ["mysql://u:p@db/app", "mongodb://u:p@db/app", "http://db/app"]) {
      expect(() => parseDatabaseUrl(url), url).toThrow(DatabaseUrlError);
    }
  });

  it("缺库名拒绝", () => {
    expect(() => parseDatabaseUrl("postgresql://u:p@db:5432")).toThrow(DatabaseUrlError);
    expect(() => parseDatabaseUrl("postgresql://u:p@db:5432/")).toThrow(DatabaseUrlError);
  });

  it("缺用户名拒绝", () => {
    expect(() => parseDatabaseUrl("postgresql://db:5432/app")).toThrow(DatabaseUrlError);
  });

  it("端口越界拒绝", () => {
    expect(() => parseDatabaseUrl("postgresql://u:p@db:0/app")).toThrow(DatabaseUrlError);
    expect(() => parseDatabaseUrl("postgresql://u:p@db:70000/app")).toThrow(DatabaseUrlError);
  });

  it("空串与乱码拒绝", () => {
    expect(() => parseDatabaseUrl("")).toThrow(DatabaseUrlError);
    expect(() => parseDatabaseUrl("not a url")).toThrow(DatabaseUrlError);
  });
});

describe("pg_dump 连接准备", () => {
  it("去掉 Prisma 参数和 URL 密码，同时保留支持的 TLS 配置", () => {
    const result = preparePgDumpConnection(
      "postgresql://backup-user:top%3Asecret@db.example/app?schema=tenant_a&connection_limit=5&sslmode=verify-full&sslrootcert=%2Fetc%2Fca.pem",
    );
    const url = new URL(result.connectionString);
    expect(url.username).toBe("backup-user");
    expect(url.password).toBe("");
    expect(url.searchParams.has("schema")).toBe(false);
    expect(url.searchParams.has("connection_limit")).toBe(false);
    expect(url.searchParams.get("sslmode")).toBe("verify-full");
    expect(url.searchParams.get("sslrootcert")).toBe("/etc/ca.pem");
    expect(result.password).toBe("top:secret");
    expect(result.connectionString).not.toContain("top%3Asecret");
  });

  it("将 Node pg 的 ssl 布尔值映射为等价的 pg_dump TLS 模式", () => {
    expect(new URL(preparePgDumpConnection("postgresql://u:p@db/app?ssl=true").connectionString).searchParams.get("sslmode"))
      .toBe("verify-full");
    expect(new URL(preparePgDumpConnection("postgresql://u:p@db/app?ssl=0").connectionString).searchParams.get("sslmode"))
      .toBe("disable");
    expect(new URL(preparePgDumpConnection("postgresql://u:p@db/app?sslmode=allow").connectionString)
      .searchParams.get("sslmode"))
      .toBe("verify-full");
    expect(() => preparePgDumpConnection("postgresql://u:p@db/app?sslmode=prefer&uselibpqcompat=true"))
      .toThrow("未验证 TLS");
    expect(() => preparePgDumpConnection("postgresql://u:p@db/app?sslmode=require&uselibpqcompat=true"))
      .toThrow("未验证 TLS");
    expect(new URL(preparePgDumpConnection("postgresql://u:p@db/app?sslmode=require&uselibpqcompat=true&sslrootcert=%2Fetc%2Fca.pem").connectionString)
      .searchParams.get("sslmode"))
      .toBe("require");
    expect(() => preparePgDumpConnection("postgresql://u:p@db/app?sslmode=prefer&uselibpqcompat=true&sslrootcert=%2Fetc%2Fca.pem"))
      .toThrow("未验证 TLS");
    expect(() => preparePgDumpConnection("postgresql://u:p@db/app?sslmode=no-verify"))
      .toThrow("未验证 TLS");
    expect(new URL(preparePgDumpConnection("postgresql://u:p@db/app?sslmode=no-verify&uselibpqcompat=true").connectionString)
      .searchParams.get("sslmode"))
      .toBe("verify-full");
    expect(() => preparePgDumpConnection("postgresql://u:p@db/app?sslmode=verify-ca&uselibpqcompat=true"))
      .toThrow("sslrootcert");
    expect(new URL(preparePgDumpConnection("postgresql://u:p@db/app?sslmode=verify-ca&uselibpqcompat=true&sslrootcert=%2Fetc%2Fca.pem").connectionString)
      .searchParams.get("sslmode"))
      .toBe("verify-ca");
    expect(
      new URL(preparePgDumpConnection("postgresql://u:p@db/app?ssl=true&sslrootcert=%2Fetc%2Fca.pem").connectionString)
        .searchParams.get("sslmode"),
    ).toBe("verify-full");
    expect(new URL(preparePgDumpConnection("postgresql://u:p@db/app?sslnegotiation=direct").connectionString)
      .searchParams.get("sslmode"))
      .toBe("verify-full");
    expect(() => preparePgDumpConnection("postgresql://u:p@db/app?ssl=0&sslnegotiation=direct"))
      .toThrow("需要启用 TLS");
  });

  it.each([
    { envMode: "", expectedMode: "disable", expectedSsl: false },
    { envMode: "disable", expectedMode: "disable", expectedSsl: false },
    { envMode: "prefer", expectedMode: "verify-full", expectedSsl: true },
    { envMode: "require", expectedMode: "verify-full", expectedSsl: true },
    { envMode: "verify-ca", expectedMode: "verify-full", expectedSsl: true },
    { envMode: "verify-full", expectedMode: "verify-full", expectedSsl: true },
    { envMode: "no-verify", expectedMode: null, expectedSsl: { rejectUnauthorized: false } },
    { envMode: "unrecognized", expectedMode: "disable", expectedSsl: false },
  ])("PGSSLMODE=$envMode 为 pg_dump 固定语义等价的 TLS 模式", ({ envMode, expectedMode, expectedSsl }) => {
    vi.stubEnv("PGSSLMODE", envMode);
    vi.stubEnv("PGSSLNEGOTIATION", "");
    const raw = "postgresql://u:p@db/app";
    const client = new Client({ connectionString: raw }) as Client & {
      connectionParameters: { ssl: unknown };
    };
    expect(client.connectionParameters.ssl).toEqual(expectedSsl);
    if (expectedMode) {
      const dump = new URL(preparePgDumpConnection(raw).connectionString);
      expect(dump.searchParams.get("sslmode")).toBe(expectedMode);
    } else {
      expect(() => preparePgDumpConnection(raw)).toThrow("未验证 TLS");
    }
  });

  it("继承 SSL 协商模式时把它写入 pg_dump URL 并拒绝明文直连", () => {
    vi.stubEnv("PGSSLMODE", "require");
    vi.stubEnv("PGSSLNEGOTIATION", "direct");
    const dump = new URL(preparePgDumpConnection("postgresql://u:p@db/app").connectionString);
    expect(dump.searchParams.get("sslmode")).toBe("verify-full");
    expect(dump.searchParams.get("sslnegotiation")).toBe("direct");

    vi.stubEnv("PGSSLMODE", "disable");
    expect(() => preparePgDumpConnection("postgresql://u:p@db/app")).toThrow("需要连接串或 PGSSLMODE 显式启用 TLS");

    vi.stubEnv("PGSSLMODE", "require");
    vi.stubEnv("PGSSLNEGOTIATION", "DIRECT");
    expect(() => preparePgDumpConnection("postgresql://u:p@db/app")).toThrow("PGSSLNEGOTIATION");

    vi.stubEnv("PGSSLMODE", "");
    vi.stubEnv("PGSSLNEGOTIATION", "direct");
    expect(() => preparePgDumpConnection("postgresql://u:p@db/app")).toThrow("需要连接串或 PGSSLMODE");
  });

  it("pg_dump 凭证不出现在参数中，特殊字符正确写入受限临时文件且结束后清理", async () => {
    let passFile = "";
    const execute = vi.fn(async (_command: string, args: string[], options: { env?: Record<string, string | undefined> }) => {
      passFile = options.env?.PGPASSFILE ?? "";
      expect(args).toContain("--schema=tenant_a");
      expect(args).not.toContain("pa%5Css%3Aword");
      expect(args.join(" ")).not.toContain("pa\\ss:word");
      const url = new URL(args.at(-1)!);
      expect(url.password).toBe("");
      expect(url.searchParams.has("schema")).toBe(false);
      expect(readFileSync(passFile, "utf8")).toBe("db.example:5544:app:backup:pa\\\\ss\\\:word\n");
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    });

    const result = await runPgDump(
      "postgresql://backup:pa%5Css%3Aword@db.example:5544/app?schema=tenant_a",
      "backup.dump",
      process.cwd(),
      5000,
      execute as typeof runCommand,
    );

    expect(result.code).toBe(0);
    expect(execute).toHaveBeenCalledOnce();
    expect(existsSync(passFile)).toBe(false);
  });
});

describe("数据库连接资源边界", () => {
  it("连接总超时后销毁仍在等待的 socket", async () => {
    const destroy = vi.fn();
    const client = {
      connect: () => new Promise(() => {}),
      connection: { stream: { destroy } },
    } as unknown as Client;

    await expect(connectClient(client, 5)).rejects.toMatchObject({ code: "ETIMEDOUT" });
    expect(destroy).toHaveBeenCalledOnce();
  });

  it("释放连接超时后强制销毁 socket", async () => {
    const destroy = vi.fn();
    const client = {
      end: () => new Promise<void>(() => {}),
      connection: { stream: { destroy } },
    } as unknown as Client;

    await closeClient(client, 5);
    expect(destroy).toHaveBeenCalledOnce();
  });

  it("runCommand 可清除父进程继承的 PGPASSWORD", async () => {
    vi.stubEnv("PGPASSWORD", "must-not-leak");
    const result = await runCommand(
      process.execPath,
      ["-e", "process.stdout.write(process.env.PGPASSWORD ?? 'unset')"],
      { cwd: process.cwd(), unsetEnv: ["PGPASSWORD"] },
    );

    expect(result.code).toBe(0);
    expect(result.stdout).toBe("unset");
  });

  it("pg_dump 不继承可改写目标主机或 TLS 验证的 libpq 环境变量", async () => {
    vi.stubEnv("PGHOSTADDR", "203.0.113.5");
    vi.stubEnv("PGSSLMODE", "require");
    vi.stubEnv("PGGSSENCMODE", "require");
    vi.stubEnv("PGCHANNELBINDING", "require");
    let childUrl = "";
    let unsetEnv: string[] = [];
    const execute = vi.fn(async (_command: string, args: string[], options: { unsetEnv?: string[] }) => {
      childUrl = args.at(-1)!;
      unsetEnv = options.unsetEnv ?? [];
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    });

    await runPgDump("postgresql://u:p@db.example/app", "backup.dump", process.cwd(), 5000, execute as typeof runCommand);

    const uri = new URL(childUrl);
    expect(uri.searchParams.get("sslmode")).toBe("verify-full");
    expect(uri.searchParams.has("hostaddr")).toBe(false);
    expect(unsetEnv).toContain("PGHOSTADDR");
    expect(unsetEnv).toContain("PGSERVICE");
    expect(unsetEnv).toContain("PGSERVICEFILE");
    expect(unsetEnv).toContain("PGSSLMODE");
    expect(unsetEnv).toContain("PGGSSENCMODE");
    expect(unsetEnv).toContain("PGCHANNELBINDING");
    expect(unsetEnv).toContain("PGSSLROOTCERT");
  });
});

describe("目标描述（脱敏）", () => {
  it("不含密码，只留 user@host:port/db", () => {
    const text = describeTarget(parseDatabaseUrl("postgresql://licensing:sup3r@10.0.0.5:5432/app"));
    expect(text).toBe("licensing@10.0.0.5:5432/app");
    expect(text).not.toContain("sup3r");
  });
});

describe("数据库错误映射", () => {
  it("已知 SQLSTATE 都有中文解释", () => {
    for (const code of ["28P01", "3D000", "42501", "53300", "57P03"]) {
      expect(ERROR_MAP[code], code).toBeTruthy();
      expect(ERROR_MAP[code].message.length).toBeGreaterThan(0);
    }
  });

  it("28P01 → 用户名或密码错误", () => {
    const mapped = mapError({ code: "28P01" });
    expect(mapped.message).toContain("密码");
    expect(mapped.hint).toBeTruthy();
  });

  it("3D000 → 数据库不存在", () => {
    expect(mapError({ code: "3D000" }).message).toContain("不存在");
  });

  it("ECONNREFUSED → 端口没有服务监听", () => {
    const mapped = mapError({ code: "ECONNREFUSED" });
    expect(mapped.message).toContain("监听");
    expect(mapped.hint).toBeTruthy();
  });

  it("ENOTFOUND → 域名解析失败", () => {
    expect(mapError({ code: "ENOTFOUND" }).message).toContain("解析");
  });

  it("未知错误保留原文而不是吞掉", () => {
    const mapped = mapError(new Error("某种没见过的错误"));
    expect(mapped.message).toContain("某种没见过的错误");
  });

  it("字符串错误也能处理", () => {
    expect(mapError("boom").message).toContain("boom");
  });
});
