import { prisma } from "@/lib/db";

const CLEANUP_INTERVAL_MS = 15 * 60_000;
const CLEANUP_BATCH_SIZE = 2_000;

/** Delete an oldest-first bounded batch of API logs using each organization's configured retention. */
export async function pruneExpiredApiRequestLogs(batchSize = CLEANUP_BATCH_SIZE): Promise<number> {
  return prisma.$executeRaw`
    WITH candidates AS (
      SELECT l.id
      FROM api_request_logs AS l
      LEFT JOIN organizations AS o ON o.id = l.organization_id
      CROSS JOIN LATERAL (
        SELECT CASE
          WHEN COALESCE(o.settings->>'apiRequestLogRetentionDays', '') ~ '^[0-9]{1,3}$' THEN
            CASE
              WHEN (o.settings->>'apiRequestLogRetentionDays')::int BETWEEN 1 AND 365
                THEN (o.settings->>'apiRequestLogRetentionDays')::int
              ELSE 30
            END
          ELSE 30
        END AS retention_days
      ) AS retention
      WHERE l.created_at < now() - make_interval(days => retention.retention_days)
      ORDER BY l.created_at ASC, l.id ASC
      LIMIT ${batchSize}
      FOR UPDATE OF l SKIP LOCKED
    )
    DELETE FROM api_request_logs AS l
    USING candidates
    WHERE l.id = candidates.id
  `;
}

/** Delete an oldest-first bounded batch of audit logs using each organization's configured retention. */
export async function pruneExpiredAuditLogs(batchSize = CLEANUP_BATCH_SIZE): Promise<number> {
  return prisma.$executeRaw`
    WITH candidates AS (
      SELECT l.id
      FROM audit_logs AS l
      LEFT JOIN organizations AS o ON o.id = l.organization_id
      CROSS JOIN LATERAL (
        SELECT CASE
          WHEN COALESCE(o.settings->>'auditLogRetentionDays', '') ~ '^[0-9]{1,4}$' THEN
            CASE
              WHEN (o.settings->>'auditLogRetentionDays')::int BETWEEN 30 AND 3650
                THEN (o.settings->>'auditLogRetentionDays')::int
              ELSE 180
            END
          ELSE 180
        END AS retention_days
      ) AS retention
      WHERE l.created_at < now() - make_interval(days => retention.retention_days)
      ORDER BY l.created_at ASC, l.id ASC
      LIMIT ${batchSize}
      FOR UPDATE OF l SKIP LOCKED
    )
    DELETE FROM audit_logs AS l
    USING candidates
    WHERE l.id = candidates.id
  `;
}

/** Start an immediate and periodic bounded cleanup; row locks coordinate multiple app instances. */
export function startLogRetentionCleanup(): void {
  let running = false;

  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const apiLogs = await pruneExpiredApiRequestLogs();
      const auditLogs = await pruneExpiredAuditLogs();
      if (apiLogs > 0 || auditLogs > 0) {
        console.log(`[log-retention] removed api=${apiLogs} audit=${auditLogs} expired records`);
      }
    } catch (error) {
      console.error("[log-retention] cleanup failed", error);
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => void tick(), CLEANUP_INTERVAL_MS);
  timer.unref?.();
  setTimeout(() => void tick(), 1_000).unref?.();
}
