import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { config } from "@/lib/config";
import { restoreEnvironment, restoreIntoScratch } from "@/lib/services/backup/pg";

const run = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async () => {
  const { promisify } = await import("node:util");
  return { execFile: Object.assign(vi.fn(), { [promisify.custom]: run }) };
});
vi.mock("@/lib/config", () => ({ config: { databaseUrl: "", deploymentEnv: "" } }));

describe("隔离恢复演练", () => {
  const restore = () => restoreIntoScratch(Buffer.from("dump"), { tables: 10, licenses: 3 });
  beforeEach(() => {
    vi.stubEnv("BACKUP_LOCAL_RESTORE", "true");
    Object.assign(config, { databaseUrl: "postgresql://test@127.0.0.1:5432/fixture", deploymentEnv: "sandbox" });
    run.mockReset().mockReturnValue({ child: {}, stdout: Buffer.from("10|3|0") });
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("默认通过容器演练，建库失败时绝不删库", async () => {
    vi.stubEnv("BACKUP_LOCAL_RESTORE", undefined);
    run.mockImplementationOnce(() => { throw new Error("创建临时库失败"); });
    expect(restoreEnvironment()).toBe("isolated-container-db");
    expect((await restore()).ok).toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][0]).toBe("docker");
    expect(run.mock.calls[0][1]).toContain("createdb");
  });

  it("生产配置或非回环地址无法发起本机演练", async () => {
    Object.assign(config, { deploymentEnv: "production" });
    expect((await restore()).ok).toBe(false);
    Object.assign(config, { deploymentEnv: "development", databaseUrl: "postgresql://test@example.invalid/fixture" });
    expect((await restore()).ok).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it("导入失败时只清理本次创建的临时库", async () => {
    run.mockReturnValueOnce({ child: {} }).mockImplementationOnce(() => { throw new Error("导入失败"); });
    expect((await restore()).ok).toBe(false);
    expect(run.mock.calls.map(([tool]) => tool)).toEqual(["createdb", "pg_restore", "dropdb"]);
    const scratch = run.mock.calls[0][1].at(-1);
    expect(scratch).toMatch(/^licensing_restore_[a-f0-9]{32}$/);
    for (const [, args] of run.mock.calls) expect(args).toContain(scratch);
  });
});
