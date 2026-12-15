import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { config } from "@/lib/config";
import { BackupAdapterError } from "./types";

const run = promisify(execFile);
const container = process.env.BACKUP_PG_CONTAINER ?? "licensing-pg";

export interface DumpOutput {
  buffer: Buffer;
  toolVersion: string;
  strategy: "docker" | "local";
}

export function restoreEnvironment() {
  if (process.env.BACKUP_LOCAL_RESTORE === "true") return "isolated-local-db";
  // Compose 镜像内置 PostgreSQL 客户端，直接连接数据库服务，无需 Docker socket。
  return process.env.BACKUP_PG_CLIENT === "local" ? "isolated-client-db" : "isolated-container-db";
}

/** 只在显式开启的开发或沙箱实例上启用本机临时库，固定回环地址，避免 libpq 接受环境里的其他目标。 */
function localRestoreHost(url: URL): string {
  const host = url.hostname === "[::1]" ? "::1" : url.hostname;
  if (!["sandbox", "development"].includes(config.deploymentEnv) || !["localhost", "127.0.0.1", "::1"].includes(host)) {
    throw new BackupAdapterError("RESTORE_UNAVAILABLE", "本机恢复演练仅允许开发或沙箱环境的回环数据库");
  }
  return host === "localhost" ? "127.0.0.1" : host;
}

/** 复用一套客户端参数。密码仅通过环境变量传递，避免出现在命令行和错误详情里。 */
function pgClient(url: URL, local: boolean, host?: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, PGPASSWORD: decodeURIComponent(url.password) };
  if (host) env.PGHOSTADDR = host;
  else delete env.PGHOSTADDR;
  const sslmode = url.searchParams.get("sslmode");
  if (local && sslmode) env.PGSSLMODE = sslmode;
  const connection = ["--no-password", "--username", decodeURIComponent(url.username)];
  if (local) connection.push("--host", host ?? url.hostname.replace(/^\[|\]$/g, ""), "--port", url.port || "5432");

  return async (tool: string, args: string[], input?: Buffer) => {
    const command = local ? tool : "docker";
    const prefix = local ? [] : ["exec", "-i", "-e", "PGPASSWORD", container, tool];
    const result = run(command, [...prefix, ...connection, ...args], {
      env, windowsHide: true, timeout: 600_000, maxBuffer: 512 * 1024 * 1024, encoding: "buffer",
    });
    // pg_restore 直接从 stdin 读取明文。若进程提前退出，统一由退出码报告失败。
    result.child.stdin?.on("error", () => result.child.kill()).end(input);
    return (await result).stdout;
  };
}

export async function pgDump(snapshot: string): Promise<DumpOutput> {
  const url = new URL(config.databaseUrl);
  const options = { windowsHide: true, timeout: 10_000 };
  // 默认优先使用与服务器同版本的容器工具。显式本机演练时，导出和恢复都指向同一台本机。
  const mode = restoreEnvironment();
  const docker = mode === "isolated-container-db" ? await run("docker", ["exec", container, "pg_dump", "--version"], options).catch(() => null) : null;
  const version = docker ?? await run("pg_dump", ["--version"], options).catch(() => {
    throw new BackupAdapterError("PG_DUMP_MISSING", "当前备份环境缺少可用的 pg_dump");
  });
  const exec = pgClient(url, !docker, mode === "isolated-local-db" ? localRestoreHost(url) : undefined);
  const buffer = await exec("pg_dump", [
    "--format=custom", "--no-owner", "--no-privileges", "--compress=6",
    "--snapshot", snapshot, "--dbname", decodeURIComponent(url.pathname.slice(1)),
  ]).catch((error: Error) => {
    throw new BackupAdapterError("PG_DUMP_FAILED", error.message);
  });
  return { buffer, toolVersion: version.stdout.trim(), strategy: docker ? "docker" : "local" };
}

export interface RestoreCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface RestoreOutcome {
  ok: boolean;
  checks: RestoreCheck[];
  rtoSeconds: number;
}

/** 在独立空库里恢复和对账。只有本次创建成功的数据库才允许清理。 */
export async function restoreIntoScratch(dump: Buffer, expected: { tables: number; licenses: number } | null): Promise<RestoreOutcome> {
  const startedAt = Date.now();
  const scratch = `licensing_restore_${randomUUID().replaceAll("-", "")}`;
  const checks: RestoreCheck[] = [];
  try {
    const url = new URL(config.databaseUrl);
    const mode = restoreEnvironment();
    const exec = pgClient(url, mode !== "isolated-container-db", mode === "isolated-local-db" ? localRestoreHost(url) : undefined);
    await exec("createdb", ["--template=template0", scratch]);
    checks.push({ name: "创建临时数据库", ok: true, detail: scratch });
    try {
      await exec("pg_restore", ["--exit-on-error", "--no-owner", "--no-privileges", "--dbname", scratch], dump);
      const result = await exec("psql", [
        "-X", "-v", "ON_ERROR_STOP=1", "--dbname", scratch, "-tAc",
        `select (select count(*) from information_schema.tables where table_schema = 'public'),
                (select count(*) from licenses),
                (select count(*) from licenses where id is null) +
                (select count(*) from license_keys k left join licenses l on l.id = k.license_id
                 where k.key_hash is null or l.id is null)`,
      ]);
      const [tableCount, licenseCount, brokenRows] = result.toString().trim().split("|").map(Number);
      checks.push({
        name: expected ? "表数量对账" : "旧备份表数量",
        ok: expected ? tableCount === expected.tables : tableCount > 0,
        detail: `恢复后 ${tableCount} 张，${expected ? `备份时 ${expected.tables} 张` : "旧作业无快照计数"}`,
      }, {
        name: expected ? "授权行数对账" : "旧备份授权行数",
        ok: expected ? licenseCount === expected.licenses : licenseCount >= 0,
        detail: `恢复后 ${licenseCount} 行，${expected ? `备份时 ${expected.licenses} 行` : "旧作业无快照计数"}`,
      }, {
        name: "关键列完整性",
        ok: brokenRows === 0,
        detail: `异常行 ${brokenRows}`,
      });
    } finally {
      try {
        await exec("dropdb", [scratch]);
      } catch {
        checks.push({ name: "临时库清理失败", ok: false, detail: scratch });
      }
    }
  } catch (error) {
    checks.push({ name: "恢复失败", ok: false, detail: (error as Error).message.slice(0, 300) });
  }

  return {
    ok: checks.every((item) => item.ok),
    checks,
    rtoSeconds: Math.round((Date.now() - startedAt) / 1000),
  };
}
