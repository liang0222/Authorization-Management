import { randomUUID } from "node:crypto";
import { mkdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { PrismaClient } from "@/generated/prisma/client";
import { config } from "@/lib/config";
import { sweepStagingFiles } from "@/lib/services/backup/retention";

let prisma: PrismaClient | undefined;
const organizationIds: string[] = [];
const backupIds: string[] = [];
const stagingPaths: string[] = [];
let organizationAId = "";
let organizationBId = "";
let backupA = "";
let backupB = "";
let pathA = "";
let pathB = "";

describe("备份暂存清理的组织隔离", () => {
  beforeAll(async () => {
    const databaseUrl = process.env.LICENSE_DB_URL ?? "";
    if (!databaseUrl.includes("licensing_stage5")) {
      throw new Error(
        `拒绝在非阶段5临时库上运行暂存清理隔离测试（LICENSE_DB_URL=${databaseUrl ? "<已设置但不是阶段库>" : "<未设置>"}）。`,
      );
    }

    ({ prisma } = await import("@/lib/db"));
    const suffix = randomUUID().replaceAll("-", "");
    const orgA = await prisma.organizations.create({
      data: { name: `暂存清理 A ${suffix}`, slug: `staging-sweep-a-${suffix}` },
      select: { id: true },
    });
    organizationAId = orgA.id;
    organizationIds.push(orgA.id);

    const orgB = await prisma.organizations.create({
      data: { name: `暂存清理 B ${suffix}`, slug: `staging-sweep-b-${suffix}` },
      select: { id: true },
    });
    organizationBId = orgB.id;
    organizationIds.push(orgB.id);

    backupA = `bkp_staging_sweep_a_${suffix}`;
    backupB = `bkp_staging_sweep_b_${suffix}`;
    backupIds.push(backupA, backupB);
    pathA = join(config.backupLocalDir, `${backupA}.zmbk`);
    pathB = join(config.backupLocalDir, `${backupB}.zmbk`);
    stagingPaths.push(pathA, pathB);

    await mkdir(config.backupLocalDir, { recursive: true });
    await writeFile(pathA, "organization A backup");
    await writeFile(pathB, "organization B backup");
    const oldTimestamp = new Date(Date.now() - 8 * 24 * 60 * 60_000);
    await Promise.all([utimes(pathA, oldTimestamp, oldTimestamp), utimes(pathB, oldTimestamp, oldTimestamp)]);

    await prisma.backup_jobs.create({
      data: {
        organization_id: organizationAId,
        backup_id: backupA,
        status: "failed",
        local_path: pathA,
      },
    });
    await prisma.backup_jobs.create({
      data: {
        organization_id: organizationBId,
        backup_id: backupB,
        status: "succeeded",
        local_path: pathB,
      },
    });
  });

  afterAll(async () => {
    await Promise.all(stagingPaths.map((path) => rm(path, { force: true })));
    if (!prisma) return;
    if (backupIds.length > 0) {
      await prisma.backup_jobs.deleteMany({ where: { backup_id: { in: backupIds } } });
    }
    if (organizationIds.length > 0) {
      await prisma.organizations.deleteMany({ where: { id: { in: organizationIds } } });
    }
  });

  it("组织 A 清理自己的过期暂存文件时保留组织 B 的备份", async () => {
    const result = await sweepStagingFiles({
      organizationId: organizationAId,
      orphanGraceHours: 0,
      failedGraceDays: 7,
    });

    expect(result.deletedIds).toContain(backupA);
    expect(result.deletedIds).not.toContain(backupB);
    await expect(stat(pathA)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(pathB)).resolves.toBeDefined();

    const otherTenantJob = await prisma!.backup_jobs.findUniqueOrThrow({ where: { backup_id: backupB } });
    expect(otherTenantJob.organization_id).toBe(organizationBId);
    expect(otherTenantJob.local_path).toBe(pathB);
  });
});
