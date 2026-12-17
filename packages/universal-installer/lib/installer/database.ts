/**
 * 数据库连接与初始化条件探测（规格 §五 第 9、10 步）。
 *
 * 设计原则：
 * - 只用 `pg` 的 Client，短连接，用完立刻 end()，绝不留连接池。
 * - 所有 SQL 都是固定语句，没有任何字符串拼接，因此不存在注入面。
 * - 错误必须分类到人能看懂的中文原因（Phase 7 要求分别测「密码错误」与「库不存在」，
 *   这两种在 PG 里是 28P01 与 3D000，必须能区分开）。
 */
import { Client } from "pg";
import { isIP } from "node:net";
import type {
  DatabaseInspection,
  DatabaseTestResult,
  InstallerConfigInput,
} from "./contract";

export interface ParsedDatabaseUrl {
  scheme: string;
  host: string;
  port: number;
  database: string;
  username: string;
  /** 已做 URL 解码的明文密码；只允许在内存里传给 pg，绝不落盘/落日志。 */
  password: string;
  searchPath?: string;
  raw: string;
  /** Connection URL with Prisma-only query parameters removed. */
  driverUrl: string;
}

const PRISMA_ONLY_QUERY_PARAMS = new Set([
  "schema",
  "connection_limit",
  "pool_timeout",
  "pgbouncer",
  "statement_cache_size",
]);

const UNSUPPORTED_CROSS_DRIVER_QUERY_PARAMS = new Set([
  "hostaddr",
  "service",
  "servicefile",
  "target_session_attrs",
  "load_balance_hosts",
  "gssencmode",
  "channel_binding",
  "passfile",
  "requirepeer",
  "connect_timeout",
]);

const SHARED_CONNECTION_QUERY_PARAMS = new Set(["host", "port", "user", "password", "application_name", "client_encoding", "options"]);

const SUPPORTED_TLS_QUERY_PARAMS = new Set([
  "ssl",
  "sslmode",
  "sslcert",
  "sslkey",
  "sslrootcert",
  "sslnegotiation",
  "uselibpqcompat",
]);

export class DatabaseUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DatabaseUrlError";
  }
}

/** Normalize hostnames while keeping IPv6 literals unbracketed for pg options. */
function normalizeHost(value: string): string | null {
  const host = value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1) : value;
  if (!host || /[\s,/?#@]/.test(host)) return null;

  const probe = new URL("postgresql://localhost");
  const ipv6 = isIP(host) === 6;
  probe.hostname = ipv6 ? `[${host}]` : host;
  const normalized = probe.hostname.replace(/^\[(.*)\]$/, "$1");
  if (!normalized || (normalized === "localhost" && host.toLowerCase() !== "localhost")) return null;
  if (host.includes(":") && !ipv6) return null;
  return normalized;
}

function setUrlHostname(url: URL, host: string): void {
  url.hostname = isIP(host) === 6 ? `[${host}]` : host;
}

/** Remove Prisma pool/schema options while preserving PostgreSQL TLS parameters. */
export function sanitizePostgresConnectionString(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new DatabaseUrlError("数据库连接串格式不合法，应形如 postgresql://用户:密码@主机:端口/库名");
  }

  const seenParameters = new Set<string>();
  for (const key of url.searchParams.keys()) {
    const normalized = key.toLowerCase();
    if (seenParameters.has(normalized)) {
      throw new DatabaseUrlError(`连接串参数 ${key} 重复，无法保证不同 PostgreSQL 驱动连接到同一目标`);
    }
    seenParameters.add(normalized);
    if (key !== normalized) {
      throw new DatabaseUrlError(`连接参数 ${key} 必须使用小写名称 ${normalized}`);
    }
    if (normalized.startsWith("ssl") && !SUPPORTED_TLS_QUERY_PARAMS.has(normalized)) {
      throw new DatabaseUrlError(`当前 PostgreSQL 驱动不支持 TLS 参数 ${key}`);
    }
    if (UNSUPPORTED_CROSS_DRIVER_QUERY_PARAMS.has(normalized)) {
      throw new DatabaseUrlError(`当前安装器不支持连接参数 ${key}，无法保证 Node pg 与 pg_dump 使用相同连接语义`);
    }
    if (
      !PRISMA_ONLY_QUERY_PARAMS.has(normalized) &&
      !SUPPORTED_TLS_QUERY_PARAMS.has(normalized) &&
      normalized !== "uselibpqcompat" &&
      !SHARED_CONNECTION_QUERY_PARAMS.has(normalized)
    ) {
      throw new DatabaseUrlError(`当前安装器不支持连接参数 ${key}，无法保证 Node pg 与 pg_dump 使用相同连接语义`);
    }
  }
  const ssl = url.searchParams.get("ssl")?.toLowerCase();
  if (ssl !== undefined) {
    if (!["true", "1", "false", "0"].includes(ssl)) {
      throw new DatabaseUrlError("ssl 参数只支持 true、false、1 或 0");
    }
    // pg-connection-string converts `0` to boolean false but leaves `false` as a
    // truthy string. Canonicalize it so Client and pg_dump agree to disable TLS.
    url.searchParams.set("ssl", ssl === "false" ? "0" : ssl);
  }
  const sslMode = url.searchParams.get("sslmode")?.toLowerCase();
  if (sslMode !== undefined) {
    if (!["disable", "allow", "prefer", "require", "verify-ca", "verify-full", "no-verify"].includes(sslMode)) {
      throw new DatabaseUrlError("sslmode 值不受当前 PostgreSQL 驱动支持");
    }
    url.searchParams.set("sslmode", sslMode);
  }
  const sslNegotiation = url.searchParams.get("sslnegotiation")?.toLowerCase();
  if (sslNegotiation !== undefined) {
    if (!["postgres", "direct"].includes(sslNegotiation)) {
      throw new DatabaseUrlError("sslnegotiation 只支持 postgres 或 direct");
    }
    url.searchParams.set("sslnegotiation", sslNegotiation);
  }
  const libpqCompat = url.searchParams.get("uselibpqcompat")?.toLowerCase();
  if (libpqCompat !== undefined) {
    if (!["true", "false"].includes(libpqCompat)) {
      throw new DatabaseUrlError("uselibpqcompat 只支持 true 或 false");
    }
    url.searchParams.set("uselibpqcompat", libpqCompat);
  }

  for (const key of [...url.searchParams.keys()]) {
    const normalized = key.toLowerCase();
    if (PRISMA_ONLY_QUERY_PARAMS.has(normalized)) {
      url.searchParams.delete(key);
      continue;
    }
  }
  return url.toString();
}

/** Build a password-free pg_dump URL and expose decoded credentials for a temporary pgpass file. */
export function preparePgDumpConnection(raw: string): {
  connectionString: string;
  schema: string;
  host: string;
  port: number;
  database: string;
  username: string;
  password: string;
} {
  const parsed = parseDatabaseUrl(raw);
  const url = new URL(parsed.driverUrl);
  const sslMode = url.searchParams.get("sslmode");
  const libpqCompat = url.searchParams.get("uselibpqcompat") === "true";
  const urlSslNegotiation = url.searchParams.get("sslnegotiation");
  let sslNegotiation = urlSslNegotiation;
  if (!sslNegotiation && process.env.PGSSLNEGOTIATION) {
    sslNegotiation = process.env.PGSSLNEGOTIATION;
    if (!["postgres", "direct"].includes(sslNegotiation)) {
      throw new DatabaseUrlError("PGSSLNEGOTIATION 只支持 postgres 或 direct");
    }
    url.searchParams.set("sslnegotiation", sslNegotiation);
  }
  const hasTlsFiles =
    url.searchParams.has("sslcert") || url.searchParams.has("sslkey") || url.searchParams.has("sslrootcert");
  const ssl = url.searchParams.get("ssl");
  const sslEnabled = ssl === "true" || ssl === "1";
  const sslDisabled = ssl === "false" || ssl === "0";
  const directNegotiationFromUrl = urlSslNegotiation === "direct";
  const pgSslMode = process.env.PGSSLMODE;
  const nodeTlsEnabled = (() => {
    if (sslMode !== null) return sslMode !== "disable";
    if (ssl !== null) return sslEnabled;
    if (hasTlsFiles || directNegotiationFromUrl) return true;
    return ["no-verify", "prefer", "require", "verify-ca", "verify-full"].includes(pgSslMode ?? "");
  })();
  if (sslNegotiation === "direct" && !nodeTlsEnabled && !directNegotiationFromUrl) {
    throw new DatabaseUrlError("PGSSLNEGOTIATION=direct 需要连接串或 PGSSLMODE 显式启用 TLS");
  }
  const noVerifyByEnvironment =
    !sslMode && ssl === null && !hasTlsFiles && !directNegotiationFromUrl && pgSslMode === "no-verify";
  if (
    noVerifyByEnvironment ||
    (sslMode === "no-verify" && !libpqCompat) ||
    (libpqCompat && sslMode === "prefer") ||
    (libpqCompat && sslMode === "require" && !url.searchParams.has("sslrootcert"))
  ) {
    throw new DatabaseUrlError("当前 pg_dump 无法保证未验证 TLS 与 Node pg 的证书策略一致，已拒绝生成数据库备份");
  }
  if (libpqCompat && sslMode === "verify-ca" && !url.searchParams.has("sslrootcert")) {
    throw new DatabaseUrlError("sslmode=verify-ca&uselibpqcompat=true 需要在连接串中提供 sslrootcert");
  }
  if (sslMode === "no-verify" && libpqCompat) {
    // The compatibility parser does not implement no-verify, so it keeps Node's
    // default certificate verification.
    url.searchParams.set("sslmode", "verify-full");
  } else if (sslMode === "allow") {
    // pg-connection-string does not implement libpq's allow fallback; it always
    // creates a TLS options object, so keep pg_dump on verified TLS.
    url.searchParams.set("sslmode", "verify-full");
  } else if (sslMode === "prefer" && libpqCompat) {
    // Node's compatibility mode disables certificate checks for `prefer` but does
    // not implement libpq's plaintext fallback. `require` matches its TLS-only path.
    url.searchParams.set("sslmode", "require");
  } else if (!sslMode && (hasTlsFiles || sslEnabled || sslNegotiation === "direct")) {
    // pg-connection-string replaces the boolean with a TLS options object when
    // certificate paths are present, so Node default certificate validation applies
    // even if ssl=false was also supplied. Bare ssl=true and URL direct negotiation
    // also use Node TLS defaults, which verify the certificate and hostname.
    url.searchParams.set("sslmode", "verify-full");
  } else if (!sslMode && sslDisabled) {
    url.searchParams.set("sslmode", "disable");
  } else if (!sslMode && ["prefer", "require", "verify-ca", "verify-full"].includes(pgSslMode ?? "")) {
    // node-postgres maps these PGSSLMODE values to `ssl: true`, whose TLS defaults
    // verify the certificate and hostname. Freeze that effective mode into the URI
    // so libpq does not apply its weaker `require` semantics from the environment.
    url.searchParams.set("sslmode", "verify-full");
  } else if (!sslMode) {
    // Node-postgres defaults to SSL off; libpq's default is `prefer`, so pin it.
    url.searchParams.set("sslmode", "disable");
  } else if (!libpqCompat && sslMode && ["prefer", "require", "verify-ca"].includes(sslMode)) {
    // node-postgres currently treats these modes as verify-full unless libpq
    // compatibility is enabled; keep pg_dump at the same verification strength.
    url.searchParams.set("sslmode", "verify-full");
  }
  if (sslNegotiation === "direct" && (sslDisabled || url.searchParams.get("sslmode") === "disable")) {
    throw new DatabaseUrlError("sslnegotiation=direct 需要启用 TLS");
  }
  url.searchParams.delete("ssl");
  // This is a node-postgres parser switch, not a libpq connection parameter.
  url.searchParams.delete("uselibpqcompat");
  url.username = parsed.username;
  url.password = "";
  url.searchParams.delete("user");
  url.searchParams.delete("password");
  return {
    connectionString: url.toString(),
    schema: parsed.searchPath ?? "public",
    host: parsed.host,
    port: parsed.port,
    database: parsed.database,
    username: parsed.username,
    password: parsed.password,
  };
}

export function parseDatabaseUrl(raw: string): ParsedDatabaseUrl {
  const trimmed = raw.trim();
  if (!trimmed) throw new DatabaseUrlError("数据库连接串为空");

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new DatabaseUrlError("数据库连接串格式不合法，应形如 postgresql://用户:密码@主机:端口/库名");
  }

  const scheme = url.protocol.replace(/:$/, "");
  if (scheme !== "postgres" && scheme !== "postgresql") {
    throw new DatabaseUrlError(`不支持的数据库类型 ${scheme}，当前适配器只支持 postgresql`);
  }

  let database: string;
  try {
    database = decodeURIComponent(url.pathname.replace(/^\//, ""));
  } catch {
    throw new DatabaseUrlError("连接串中的库名编码不合法");
  }
  if (!database) throw new DatabaseUrlError("连接串里没有库名");

  const sanitizedUrl = new URL(sanitizePostgresConnectionString(trimmed));
  const hostCandidate = url.searchParams.get("host") || url.hostname || "127.0.0.1";
  if (hostCandidate.startsWith("/")) {
    throw new DatabaseUrlError("当前安装器不支持 PostgreSQL Unix domain socket，请使用 TCP 主机名或 IP 地址");
  }
  const canonicalHost = normalizeHost(hostCandidate);
  if (!canonicalHost) {
    throw new DatabaseUrlError("连接串中的数据库主机名不合法");
  }
  const portText = url.searchParams.has("port") ? url.searchParams.get("port") ?? "" : url.port || "5432";
  const port = Number(portText);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new DatabaseUrlError(`端口不合法：${portText}`);
  }

  let authorityUsername: string;
  let authorityPassword: string;
  try {
    authorityUsername = decodeURIComponent(url.username);
    authorityPassword = decodeURIComponent(url.password);
  } catch {
    throw new DatabaseUrlError("连接串中的用户名或密码编码不合法");
  }
  const username = url.searchParams.get("user") || authorityUsername;
  if (!username) throw new DatabaseUrlError("连接串里没有用户名");
  const password = url.searchParams.get("password") || authorityPassword;

  // Canonicalize connection target and credentials so query-string overrides cannot
  // make diagnostics/pgpass describe a different server than node-postgres connects to.
  sanitizedUrl.searchParams.delete("host");
  sanitizedUrl.searchParams.delete("port");
  sanitizedUrl.searchParams.delete("user");
  sanitizedUrl.searchParams.delete("password");
  sanitizedUrl.username = username;
  sanitizedUrl.password = password;
  setUrlHostname(sanitizedUrl, canonicalHost);
  sanitizedUrl.port = String(port);
  const host = canonicalHost;
  if (!host || !sanitizedUrl.port) throw new DatabaseUrlError("数据库主机名或端口不合法");

  return {
    scheme,
    host,
    port,
    database,
    username,
    password,
    searchPath: url.searchParams.get("schema") || undefined,
    raw: trimmed,
    driverUrl: sanitizedUrl.toString(),
  };
}

/** 已经脱敏的连接描述，可安全展示与记日志。 */
export function describeTarget(parsed: ParsedDatabaseUrl): string {
  return `${parsed.username}@${parsed.host}:${parsed.port}/${parsed.database}`;
}

/** SQLSTATE / 网络错误码 → 中文解释。导出是为了让测试与运维文档共用同一份。 */
export const ERROR_MAP: Record<string, { message: string; hint: string }> = {
  "28P01": { message: "用户名或密码错误", hint: "核对连接串里的用户名与密码；注意密码里的特殊字符要 URL 编码" },
  "28000": { message: "认证失败", hint: "检查 pg_hba.conf 是否允许该来源与认证方式" },
  "3D000": { message: "数据库不存在", hint: "先在 PostgreSQL 里创建该库，或把库名改成已存在的库" },
  "42501": { message: "权限不足", hint: "该用户需要目标库的 CONNECT 与 CREATE 权限" },
  "42P07": { message: "对象已存在", hint: "目标库里已有同名表，确认是否装到了错误的库" },
  "53300": { message: "数据库连接数已满", hint: "调大 max_connections 或减少并发安装" },
  "57P03": { message: "数据库正在启动，暂不接受连接", hint: "等几秒后重试" },
};

/** 把数据库/网络错误翻成用户能看懂的中文；未知错误保留原文，不吞掉。 */
export function mapError(error: unknown): { code?: string; message: string; hint?: string } {
  const err = error as NodeJS.ErrnoException & { code?: string; detail?: string; message?: string };
  const code = err?.code;

  if (code && ERROR_MAP[code]) {
    return { code, message: ERROR_MAP[code].message, hint: ERROR_MAP[code].hint };
  }
  switch (code) {
    case "ECONNREFUSED":
      return {
        code,
        message: "目标端口没有服务在监听",
        hint: "确认 PostgreSQL 已启动、端口正确，且监听地址允许本机连接",
      };
    case "ENOTFOUND":
      return { code, message: "主机名解析失败", hint: "检查主机名拼写，或改用 IP 地址" };
    case "ETIMEDOUT":
      return { code, message: "连接超时", hint: "检查防火墙、安全组与 PostgreSQL 的 listen_addresses" };
    case "EHOSTUNREACH":
      return { code, message: "主机不可达", hint: "检查网络连通性" };
    case "ECONNRESET":
      return { code, message: "连接被对端重置", hint: "可能是 TLS 或 pg_hba 拒绝；查看数据库日志" };
    default:
      return {
        code,
        // 字符串型错误（pg 的某些拒绝会直接抛字符串）也要原样带出来，不能吞成「未知」。
        message: typeof error === "string" ? error : (err?.message ?? "未知数据库错误"),
        hint: "查看数据库服务端日志",
      };
  }
}

function destroyClientSocket(client: Client): void {
  try {
    client.connection.stream.destroy();
  } catch {
    // Client may have failed before creating its socket.
  }
}

/** Enforce a wall-clock deadline, including DNS and TLS negotiation. */
export async function connectClient(client: Client, timeoutMs = 12_000): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(Object.assign(new Error("数据库连接总超时"), { code: "ETIMEDOUT" }));
      destroyClientSocket(client);
    }, timeoutMs);
  });
  try {
    await Promise.race([client.connect().then(() => undefined), deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Close gracefully, then force-close a stuck socket within a bounded time. */
export async function closeClient(client: Client, timeoutMs = 1000): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const ended = client.end().then(() => true, () => true);
  const deadline = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  const closed = await Promise.race([ended, deadline]);
  if (timer) clearTimeout(timer);
  if (!closed) {
    destroyClientSocket(client);
    await Promise.race([ended, new Promise((resolve) => setTimeout(resolve, 100))]);
  }
}

function buildClient(parsed: ParsedDatabaseUrl): Client {
  return new Client({
    // pg parses sslmode, sslcert/sslkey/sslrootcert, and sslnegotiation from this URL.
    connectionString: parsed.driverUrl,
    host: parsed.host,
    port: parsed.port,
    database: parsed.database,
    user: parsed.username,
    password: parsed.password,
    // 只给安装期用的短连接，超时收紧，避免卡住 UI。
    connectionTimeoutMillis: 8000,
    statement_timeout: 15000,
    query_timeout: 15000,
    application_name: "universal-installer",
  });
}

async function connectDatabaseClient(client: Client, parsed: ParsedDatabaseUrl, timeoutMs?: number): Promise<void> {
  await connectClient(client, timeoutMs);
  const schema = parsed.searchPath || "public";
  const quotedSearchPath = '"' + schema.replace(/"/g, '""') + '"';
  await client.query("select set_config('search_path', $1, false)", [quotedSearchPath]);
}

/**
 * 从表单里取出连接串。
 *
 * 向导既支持「直接填 databaseUrl」，也支持分开填 host/port/database/username/password。
 * 早期版本这里只读 databaseUrl，导致用户在 UI 里逐项填写后点「测试连接」，
 * 永远拿到「数据库连接串为空」——这是实测暴露的缺陷，不是猜测。
 */
export function buildDatabaseUrl(input: InstallerConfigInput): string {
  const direct = String(input.database?.databaseUrl ?? "").trim();
  if (direct) return direct;

  const host = String(input.database?.host ?? "").trim();
  const port = String(input.database?.port ?? "5432").trim() || "5432";
  const database = String(input.database?.database ?? "").trim();
  const username = String(input.database?.username ?? "").trim();
  const password = String(input.database?.password ?? "");
  const schema = String(input.database?.schema ?? "public").trim() || "public";

  if (!host || !database || !username) {
    return "";
  }
  const portNumber = Number(port);
  if (!/^\d+$/.test(port) || !Number.isInteger(portNumber) || portNumber <= 0 || portNumber > 65535) return "";
  const normalizedHost = normalizeHost(host);
  if (!normalizedHost) return "";
  let url: URL;
  try {
    url = new URL("postgresql://localhost");
    url.username = username;
    url.password = password;
    setUrlHostname(url, normalizedHost);
    url.port = port;
    url.pathname = "/" + database;
    url.searchParams.set("schema", schema);
  } catch {
    return "";
  }
  if (!url.hostname || Number(url.port) !== portNumber) return "";
  return url.toString();
}

export interface TestOptions {
  /** 允许覆盖，用于测试注入。 */
  timeoutMs?: number;
}

/** 第 9 步：真的建一条连接、真的执行一条查询。 */
export async function testDatabaseConnection(
  input: InstallerConfigInput,
  options: TestOptions = {},
): Promise<DatabaseTestResult> {
  let parsed: ParsedDatabaseUrl;
  try {
    const url = buildDatabaseUrl(input);
    if (!url) {
      return {
        ok: false,
        target: "(连接信息不完整)",
        errorCode: "INCOMPLETE",
        errorMessage: "数据库连接信息不完整：需要主机、库名、用户名，或直接填连接串",
        hint: "形如 postgresql://用户:密码@主机:端口/库名",
      };
    }
    parsed = parseDatabaseUrl(url);
  } catch (error) {
    return {
      ok: false,
      target: "(连接串无效)",
      errorCode: "INVALID_URL",
      errorMessage: (error as Error).message,
      hint: "形如 postgresql://用户:密码@主机:端口/库名",
    };
  }

  const target = describeTarget(parsed);
  const started = Date.now();
  let client: Client | undefined;
  try {
    client = buildClient(parsed);
    await connectDatabaseClient(client, parsed, options.timeoutMs ?? 12000);
    const { rows } = await client.query<{ version: string; current_database: string; current_user: string }>(
      "select version() as version, current_database() as current_database, current_user as current_user",
    );
    const latencyMs = Date.now() - started;
    const version = rows[0]?.version ?? "";
    // 只取 "PostgreSQL 16.4" 这一截，别把编译参数丢给前端。
    const short = /PostgreSQL\s+[\d.]+/.exec(version)?.[0] ?? version.slice(0, 60);
    return { ok: true, target, serverVersion: short, latencyMs };
  } catch (error) {
    const mapped = mapError(error);
    return {
      ok: false,
      target,
      latencyMs: Date.now() - started,
      errorCode: mapped.code,
      errorMessage: mapped.message,
      hint: mapped.hint,
    };
  } finally {
    if (client) await closeClient(client);
  }
}

/**
 * 第 10 步：检查初始化条件。
 * 这一层只读，绝不删表、绝不 TRUNCATE（规格：数据库存在业务数据时禁止擅自清空）。
 */
export async function inspectDatabase(
  input: InstallerConfigInput,
): Promise<DatabaseInspection> {
  const empty: DatabaseInspection = {
    ok: false,
    tableCount: 0,
    looksLikeProject: false,
    appliedMigrations: 0,
    hasBusinessData: false,
    canCreate: false,
    warnings: [],
  };

  let parsed: ParsedDatabaseUrl;
  try {
    const url = buildDatabaseUrl(input);
    if (!url) {
      return { ...empty, warnings: ["数据库连接信息不完整：需要主机、库名、用户名，或直接填连接串"] };
    }
    parsed = parseDatabaseUrl(url);
  } catch (error) {
    return { ...empty, warnings: [(error as Error).message] };
  }

  let client: Client | undefined;
  try {
    client = buildClient(parsed);
    await connectDatabaseClient(client, parsed);

    const tables = await client.query<{ count: string }>(
      "select count(*)::text as count from information_schema.tables where table_schema = $1 and table_type = 'BASE TABLE'",
      [parsed.searchPath || "public"],
    );
    const tableCount = Number(tables.rows[0]?.count ?? 0);

    /*
     * 建表靠的是「目标 schema 的 CREATE 权限」，不是「数据库的 CREATE 权限」。
     * 数据库级 CREATE 只允许建 schema；一个只有 schema 级 CREATE 的用户照样能跑 Prisma 迁移。
     * 原来只查数据库级，会把这种合法配置误判成「无法建表」并直接拦死安装（实测踩到）。
     */
    const canCreate = await client.query<{ schema_ok: boolean; db_ok: boolean }>(
      "select has_schema_privilege(current_schema(), 'CREATE') as schema_ok, has_database_privilege(current_database(), 'CREATE') as db_ok",
    );
    const schemaCanCreate = Boolean(canCreate.rows[0]?.schema_ok);
    const dbCanCreate = Boolean(canCreate.rows[0]?.db_ok);

    let appliedMigrations = 0;
    let hasPrisma = false;
    if (tableCount > 0) {
      const prisma = await client.query<{ count: string }>(
        "select count(*)::text as count from information_schema.tables where table_schema = $1 and table_name = '_prisma_migrations'",
        [parsed.searchPath || "public"],
      );
      hasPrisma = Number(prisma.rows[0]?.count ?? 0) > 0;
      if (hasPrisma) {
        const applied = await client.query<{ count: string }>(
          "select count(*)::text as count from _prisma_migrations where finished_at is not null and rolled_back_at is null",
        );
        appliedMigrations = Number(applied.rows[0]?.count ?? 0);
      }
    }

    // 业务数据判定：本项目用 organizations / users 是否存在行。
    let hasBusinessData = false;
    const hasOrgs = await client.query<{ count: string }>(
      "select count(*)::text as count from information_schema.tables where table_schema = $1 and table_name = 'organizations'",
      [parsed.searchPath || "public"],
    );
    if (Number(hasOrgs.rows[0]?.count ?? 0) > 0) {
      hasBusinessData = await hasOrganizations(client);
    }

    const looksLikeProject = hasPrisma || tableCount === 0;

    const warnings: string[] = [];
    if (tableCount > 0 && !hasPrisma) {
      warnings.push(
        `目标库已有 ${tableCount} 张表，但不是本项目的 Prisma 库；继续安装可能污染既有数据，请确认库名`,
      );
    }
    if (hasBusinessData) {
      warnings.push("目标库已有业务数据（organizations 非空）；安装器不会清空它，但请确认这是你要装进去的库");
    }
    if (!schemaCanCreate) {
      warnings.push(
        `当前数据库用户没有 ${parsed.searchPath || "public"} schema 的 CREATE 权限，无法建表（数据库级 CREATE：${dbCanCreate ? "有" : "无"}）`,
      );
    } else if (!dbCanCreate) {
      /*
       * 建表只需 schema 级权限，但迁移里可能有 CREATE EXTENSION（本项目 init 迁移就要 pgcrypto），
       * 那条语句要求数据库级 CREATE。这里只告警不拦：扩展也可能已由 DBA 预装。
       */
      warnings.push(
        "数据库级 CREATE 权限缺失：建表没问题，但如果迁移脚本需要 CREATE EXTENSION（例如 pgcrypto），会在此处失败；可让 DBA 预装扩展或临时授权",
      );
    }

    return {
      ok: schemaCanCreate,
      tableCount,
      looksLikeProject,
      appliedMigrations,
      hasBusinessData,
      canCreate: schemaCanCreate,
      warnings,
    };
  } catch (error) {
    const mapped = mapError(error);
    return { ...empty, warnings: [mapped.message, ...(mapped.hint ? [mapped.hint] : [])] };
  } finally {
    if (client) await closeClient(client);
  }
}

/** 供适配器复用：用给定连接串开一个短连接，并按目标 schema 设置 search_path。 */
export async function withClient<T>(
  databaseUrl: string,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const parsed = parseDatabaseUrl(databaseUrl);
  let client: Client | undefined;
  try {
    client = buildClient(parsed);
    await connectDatabaseClient(client, parsed);
    return await fn(client);
  } finally {
    if (client) await closeClient(client);
  }
}

async function hasOrganizations(client: Client): Promise<boolean> {
  const result = await client.query<{ installed: boolean }>(
    "select exists(select 1 from organizations) as installed",
  );
  return result.rows[0].installed;
}

/** 状态页只需要安装记录和业务数据是否存在。用同一个连接按优先级读取。 */
export async function readInstallEvidence(databaseUrl: string, projectId: string) {
  return withClient(databaseUrl, async (client) => {
    const { rows: [tables] } = await client.query<{ records: boolean; orgs: boolean }>(
      "select to_regclass('installer_records') is not null as records, to_regclass('organizations') is not null as orgs",
    );
    if (tables.records) {
      const { rows: [record] } = await client.query<{ project_version: string; installed_at: Date }>(
        "select project_version, installed_at from installer_records where project_id = $1 limit 1",
        [projectId],
      );
      if (record) {
        return { dbRecord: { installedAt: record.installed_at.toISOString(), projectVersion: record.project_version } };
      }
    }
    const installed = tables.orgs && await hasOrganizations(client);
    return { probe: { installed, evidence: [installed ? "organizations 有数据" : "organizations 为空"] } };
  });
}
