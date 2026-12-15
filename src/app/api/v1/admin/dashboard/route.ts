import type { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { withAdmin } from "@/lib/auth/guard";
import { okResponse } from "@/lib/http/api";
import { EFFECTIVE_STATUS_EXPR } from "@/lib/services/license-list";

/** 工作台数据总览。 */
export async function GET(req: NextRequest) {
  return withAdmin(req, "dashboard:read", async ({ session, requestId }) => {
    const organizationId = session.organization.id;
    const timeZone = session.organization.timezone || "UTC";
    const [statusRows, [weekly], [verification24h], series, topProducts, nextToExpire, recentAudit] =
      await Promise.all([
        prisma.$queryRawUnsafe<Array<{ status: string; total: bigint; expiring: bigint }>>(
          `SELECT (${EFFECTIVE_STATUS_EXPR}) AS status, count(*) AS total,
                  count(*) FILTER (WHERE l.admin_status IN ('pending', 'active')
                    AND l.expires_at > now() AND l.expires_at < now() + interval '720 hours') AS expiring
           FROM licenses l JOIN products p ON p.id = l.product_id
           WHERE l.organization_id = $1::uuid AND l.deleted_at IS NULL
           GROUP BY 1 ORDER BY 2 DESC`,
          organizationId,
        ),
        prisma.$queryRaw<Array<{ activations: bigint; audits: bigint }>>`
          SELECT (SELECT count(*) FROM activation_events WHERE organization_id = ${organizationId}::uuid
                    AND event_type = 'activation.created' AND created_at >= now() - interval '168 hours') AS activations,
                 (SELECT count(*) FROM audit_logs WHERE organization_id = ${organizationId}::uuid
                    AND created_at >= now() - interval '168 hours') AS audits
        `,
        prisma.$queryRawUnsafe<Array<{ total: bigint; failed: bigint; avg_latency: number | null }>>(
          `SELECT count(*) AS total, count(*) FILTER (WHERE response_status >= 400) AS failed,
                  avg(latency_ms)::float AS avg_latency
           FROM api_request_logs
           WHERE organization_id = $1::uuid AND created_at >= now() - interval '24 hours'`,
          organizationId,
        ),
        // 按组织当地日历补齐 14 天。先限制时间范围，再分组，避免给所有历史日志转换时区。
        prisma.$queryRawUnsafe<Array<{ day: string; activations: bigint; total: bigint; failed: bigint }>>(
          `WITH days AS (
             SELECT (now() AT TIME ZONE $2::text)::date - n AS day FROM generate_series(0, 13) n
           ), events AS (
             SELECT (created_at AT TIME ZONE $2::text)::date AS day, count(*) AS total
             FROM activation_events
             WHERE organization_id = $1::uuid AND event_type = 'activation.created'
               AND created_at >= ((SELECT min(day) FROM days)::timestamp AT TIME ZONE $2::text)
             GROUP BY 1
           ), checks AS (
             SELECT (created_at AT TIME ZONE $2::text)::date AS day, count(*) AS total,
                    count(*) FILTER (WHERE response_status >= 400) AS failed
             FROM api_request_logs
             WHERE organization_id = $1::uuid
               AND created_at >= ((SELECT min(day) FROM days)::timestamp AT TIME ZONE $2::text)
             GROUP BY 1
           )
           SELECT to_char(d.day, 'YYYY-MM-DD') AS day, coalesce(e.total, 0) AS activations,
                  coalesce(c.total, 0) AS total, coalesce(c.failed, 0) AS failed
           FROM days d LEFT JOIN events e USING (day) LEFT JOIN checks c USING (day)
           ORDER BY d.day`,
          organizationId,
          timeZone,
        ),
        // 分别聚合后再关联，避免单产品的授权数与设备数相乘。窗口总数在 LIMIT 前计算。
        prisma.$queryRawUnsafe<Array<{
          id: string; name: string; code: string; product_type: string;
          licenses: bigint; devices: bigint; total_devices: bigint;
        }>>(
          `SELECT p.id, p.name, p.code, p.product_type::text AS product_type,
                  coalesce(l.total, 0) AS licenses, coalesce(a.total, 0) AS devices,
                  sum(coalesce(a.total, 0)) OVER ()::bigint AS total_devices
           FROM products p
           LEFT JOIN (
             SELECT product_id, count(*) AS total FROM licenses
             WHERE organization_id = $1::uuid AND deleted_at IS NULL AND admin_status IN ('pending', 'active')
             GROUP BY product_id
           ) l ON l.product_id = p.id
           LEFT JOIN (
             SELECT product_id, count(*) AS total FROM activations
             WHERE organization_id = $1::uuid AND status = 'active'
             GROUP BY product_id
           ) a ON a.product_id = p.id
           WHERE p.organization_id = $1::uuid
           ORDER BY licenses DESC, p.id LIMIT 5`,
          organizationId,
        ),
        prisma.$queryRaw<Array<{
          id: string;
          expires_at: Date;
          admin_status: string;
          product_name: string;
          customer_name: string;
        }>>`
          SELECT l.id, l.expires_at, l.admin_status, p.name AS product_name, c.name AS customer_name
          FROM licenses l JOIN products p ON p.id = l.product_id JOIN customers c ON c.id = l.customer_id
          WHERE l.organization_id = ${organizationId}::uuid AND l.deleted_at IS NULL
            AND l.admin_status IN ('pending', 'active') AND l.expires_at > now()
          ORDER BY l.expires_at ASC LIMIT 8
        `,
        prisma.$queryRaw<Array<{
          id: bigint; action: string; resource_type: string; resource_id: string | null;
          actor_name: string | null; created_at: Date;
        }>>`
          SELECT a.id, a.action, a.resource_type, a.resource_id, u.display_name AS actor_name, a.created_at
          FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_id
          WHERE a.organization_id = ${organizationId}::uuid
          ORDER BY a.created_at DESC LIMIT 8
        `,
      ]);

    const statusMap: Record<string, number> = {};
    let licenseTotals = 0;
    let expiringSoon = 0;
    for (const row of statusRows) {
      statusMap[row.status] = Number(row.total);
      licenseTotals += Number(row.total);
      expiringSoon += Number(row.expiring);
    }

    const verificationTotal = Number(verification24h.total ?? 0);
    const verificationFailed = Number(verification24h.failed ?? 0);

    return okResponse(
      {
        generatedAt: new Date().toISOString(),
        kpis: {
          licensesTotal: licenseTotals,
          licensesActive: statusMap.active ?? 0,
          expiringIn30Days: expiringSoon,
          suspended: statusMap.suspended ?? 0,
          revoked: statusMap.revoked ?? 0,
          activeDevices: Number(topProducts[0]?.total_devices ?? 0),
          activationsLast7Days: Number(weekly.activations),
          verification24h: {
            total: verificationTotal,
            failed: verificationFailed,
            successRate: verificationTotal === 0 ? null : 1 - verificationFailed / verificationTotal,
            avgLatencyMs: Math.round(Number(verification24h.avg_latency ?? 0)),
          },
          auditEvents7Days: Number(weekly.audits),
        },
        statusDistribution: Object.entries(statusMap).map(([status, total]) => ({ status, total })),
        activationSeries: series.map((row) => ({
          date: row.day,
          total: Number(row.activations),
        })),
        verificationSeries: series.map((row) => ({
          date: row.day,
          total: Number(row.total),
          failed: Number(row.failed),
        })),
        topProducts: topProducts.map((row) => ({
          id: row.id,
          name: row.name,
          code: row.code,
          type: row.product_type,
          licenses: Number(row.licenses),
          devices: Number(row.devices),
        })),
        expiringSoon: nextToExpire.map((row) => ({
          id: row.id,
          productName: row.product_name,
          customerName: row.customer_name,
          expiresAt: row.expires_at.toISOString(),
          adminStatus: row.admin_status,
        })),
        recentAudit: recentAudit.map((row) => ({
          id: row.id.toString(),
          action: row.action,
          resourceType: row.resource_type,
          resourceId: row.resource_id,
          actorName: row.actor_name ?? "系统",
          createdAt: row.created_at.toISOString(),
        })),
      },
      requestId,
    );
  });
}
