import type { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { withAdmin } from "@/lib/auth/guard";
import { ApiError, okResponse } from "@/lib/http/api";
import { PUBLIC_RATE_LIMITS } from "@/lib/domain/public-rate-limits";
import { config } from "@/lib/config";

/** 用量按组织所在时区的自然日统计；所有查询共用同一个截止时刻。 */
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/**
 * 配额水位分档。
 *
 * 为什么阈值放在服务端：前端若各写一份，同一份数据在不同页面会出现
 * 「这里橙色那里灰色」的不一致。文案也跟着档位走，前端只负责上色。
 */
const QUOTA_WARN_RATIO = 0.7;
const QUOTA_CRITICAL_RATIO = 0.9;

function parseDays(value: string | null): number {
  if (!value) return 14;
  const days = Number(value);
  if (!Number.isInteger(days) || days < 1 || days > 90) {
    throw new ApiError(400, "INVALID_REQUEST", "days 必须是 1-90 之间的整数");
  }
  return days;
}

// $1 组织、$2 天数、$3 时区、$4 截止时刻、$5 可选产品。日期范围保留原始时间列以便使用索引。
const TODAY = "($4::timestamptz AT TIME ZONE $3::text)::date";
const USAGE_FILTER = `l.organization_id = $1::uuid
  AND l.created_at >= ((${TODAY} - ($2::int - 1))::timestamp AT TIME ZONE $3::text)
  AND l.created_at <= $4::timestamptz
  AND ($5::uuid IS NULL OR l.product_id = $5::uuid)`;

interface UsageRow {
  day: string | null;
  client_errors: bigint;
  server_errors: bigint;
  rate_limited: bigint;
  total: bigint;
  succeeded: bigint;
  p50: number | null;
  p95: number | null;
  p99: number | null;
  avg_latency: number | null;
  max_latency: number | null;
}

interface ErrorRow {
  error_code: string | null;
  response_status: number;
  count: bigint;
  last_seen: Date;
}

interface RouteRow {
  route: string;
  method: string;
  count: bigint;
  client_errors: bigint;
  server_errors: bigint;
  p95: number | null;
}

interface ProductRow {
  product_id: string | null;
  product_code: string | null;
  product_name: string | null;
  count: bigint;
  client_errors: bigint;
  server_errors: bigint;
  p95: number | null;
}

interface BucketRow {
  kind: "product" | "org";
  target_id: string;
  target: string;
  scope: string;
  count: number;
  window_start: Date;
  expires_at: Date;
}

export async function GET(req: NextRequest) {
  return withAdmin(req, "verification:read", async ({ session, requestId }) => {
    const url = new URL(req.url);
    const days = parseDays(url.searchParams.get("days"));
    const productId = url.searchParams.get("productId") || null;
    if (productId && !UUID_RE.test(productId)) {
      throw new ApiError(400, "INVALID_REQUEST", "productId 必须是合法的 UUID");
    }
    const organizationId = session.organization.id;
    const timezone = session.organization.timezone || "UTC";
    // 使用带 Z 的 ISO 时间，避免原生查询的 Date 参数被 PostgreSQL 按会话时区重新解释。
    const args = [organizationId, days, timezone, new Date().toISOString(), productId];
    const [[latency, ...dailyRows], errorRows, routeRows, productRows, quota] = await Promise.all([
      // 同一组日志同时生成汇总行（日期为空，排首位）和补齐空日期的每日统计。
      prisma.$queryRawUnsafe<UsageRow[]>(
        `WITH days AS (
           SELECT ${TODAY} - n AS day FROM generate_series(0, $2::int - 1) n
         )
         SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
                count(l.id)::bigint AS total,
                count(l.id) FILTER (WHERE l.response_status < 400)::bigint AS succeeded,
                count(l.id) FILTER (WHERE l.response_status >= 400 AND l.response_status < 500
                                     AND l.response_status <> 429)::bigint AS client_errors,
                count(l.id) FILTER (WHERE l.response_status >= 500)::bigint AS server_errors,
                count(l.id) FILTER (WHERE l.response_status = 429)::bigint AS rate_limited,
                percentile_cont(0.5) WITHIN GROUP (ORDER BY l.latency_ms)::float AS p50,
                percentile_cont(0.95) WITHIN GROUP (ORDER BY l.latency_ms)::float AS p95,
                percentile_cont(0.99) WITHIN GROUP (ORDER BY l.latency_ms)::float AS p99,
                max(l.latency_ms) AS max_latency,
                avg(l.latency_ms)::float AS avg_latency
         FROM days d
         LEFT JOIN api_request_logs l ON (l.created_at AT TIME ZONE $3::text)::date = d.day
           AND ${USAGE_FILTER}
         GROUP BY GROUPING SETS ((d.day), ())
         ORDER BY d.day NULLS FIRST`,
        ...args,
      ),
      prisma.$queryRawUnsafe<ErrorRow[]>(
        `SELECT COALESCE(l.error_code, 'HTTP_' || l.response_status) AS error_code,
                min(l.response_status) AS response_status,
                count(*)::bigint AS count,
                max(l.created_at) AS last_seen
         FROM api_request_logs l
         WHERE ${USAGE_FILTER} AND l.response_status >= 400
         GROUP BY COALESCE(l.error_code, 'HTTP_' || l.response_status)
         ORDER BY count(*) DESC, 1
         LIMIT 12`,
        ...args,
      ),
      prisma.$queryRawUnsafe<RouteRow[]>(
        `SELECT l.route, l.method, count(*)::bigint AS count,
                count(*) FILTER (WHERE l.response_status >= 400 AND l.response_status < 500)::bigint AS client_errors,
                count(*) FILTER (WHERE l.response_status >= 500)::bigint AS server_errors,
                percentile_cont(0.95) WITHIN GROUP (ORDER BY l.latency_ms)::float AS p95
         FROM api_request_logs l
         WHERE ${USAGE_FILTER}
         GROUP BY l.route, l.method
         ORDER BY count(*) DESC
         LIMIT 12`,
        ...args,
      ),
      prisma.$queryRawUnsafe<ProductRow[]>(
        `SELECT l.product_id, p.code AS product_code, p.name AS product_name,
                count(*)::bigint AS count,
                count(*) FILTER (WHERE l.response_status >= 400 AND l.response_status < 500)::bigint AS client_errors,
                count(*) FILTER (WHERE l.response_status >= 500)::bigint AS server_errors,
                percentile_cont(0.95) WITHIN GROUP (ORDER BY l.latency_ms)::float AS p95
         FROM api_request_logs l
         LEFT JOIN products p ON p.id = l.product_id AND p.organization_id = l.organization_id
         WHERE ${USAGE_FILTER}
         GROUP BY l.product_id, p.code, p.name
         ORDER BY count(*) DESC`,
        ...args,
      ),
      loadQuota(organizationId, productId),
    ]);
    const total = Number(latency?.total ?? 0);
    const succeeded = Number(latency?.succeeded ?? 0);
    const round = (value: number | null | undefined) =>
      value === null || value === undefined ? null : Math.round(Number(value));

    const daily = dailyRows.map((row) => {
      const dayTotal = Number(row.total);
      const daySucceeded = Number(row.succeeded);
      return {
        date: row.day,
        total: dayTotal,
        succeeded: daySucceeded,
        clientErrors: Number(row.client_errors),
        serverErrors: Number(row.server_errors),
        rateLimited: Number(row.rate_limited),
        successRate: dayTotal === 0 ? null : Math.round((daySucceeded / dayTotal) * 10_000) / 10_000,
        p50: round(row.p50),
        p95: round(row.p95),
        avgLatency: round(row.avg_latency),
      };
    });

    return okResponse(
      {
        range: { days, timezone },
        overview: {
          totalRequests: total,
          successCount: succeeded,
          // 0-1 的小数，保留 4 位；前端不再做除法，避免两个页面口径不同。
          successRate: total === 0 ? 0 : Math.round((succeeded / total) * 10_000) / 10_000,
          requestsPerDay: Math.round(total / days),
          latency: {
            p50: round(latency?.p50),
            p95: round(latency?.p95),
            p99: round(latency?.p99),
            avg: round(latency?.avg_latency),
            max: round(latency?.max_latency),
          },
        },
        daily,
        errors: errorRows.map((row) => ({
          code: row.error_code ?? `HTTP_${row.response_status}`,
          status: row.response_status,
          count: Number(row.count),
          share: total === 0 ? 0 : Math.round((Number(row.count) / total) * 10_000) / 10_000,
          lastSeenAt: row.last_seen.toISOString(),
        })),
        routes: routeRows.map((row) => {
          const routeTotal = Number(row.count);
          const failures = Number(row.client_errors) + Number(row.server_errors);
          return {
            route: row.route,
            method: row.method,
            count: routeTotal,
            share: total === 0 ? 0 : Math.round((routeTotal / total) * 10_000) / 10_000,
            failureRate: routeTotal === 0 ? 0 : Math.round((failures / routeTotal) * 10_000) / 10_000,
            p95: round(row.p95),
          };
        }),
        products: productRows.map((row) => {
          const productTotal = Number(row.count);
          const failures = Number(row.client_errors) + Number(row.server_errors);
          return {
            productId: row.product_id,
            productCode: row.product_code,
            productName: row.product_name ?? "未知产品",
            count: productTotal,
            share: total === 0 ? 0 : Math.round((productTotal / total) * 10_000) / 10_000,
            failureRate: productTotal === 0 ? 0 : Math.round((failures / productTotal) * 10_000) / 10_000,
            p95: round(row.p95),
          };
        }),
        quota,
      },
      requestId,
    );
  });
}

/**
 * 当前窗口的配额水位。
 *
 * 直接读 `rate_limit_buckets`：那是限流器真正在计数的桶，所以这里的数字
 * 与客户端拿到的 `RateLimit-Remaining` 响应头完全一致——而不是另算一个"估算值"。
 * 过期的桶（窗口已滚过）不参与统计，否则会显示一个永远 0% 的假水位。
 */
async function loadQuota(organizationId: string, productId: string | null) {
  const rules = Object.entries(PUBLIC_RATE_LIMITS).map(([route, rule]) => ({ route, ...rule }));
  const byScope = new Map(rules.map((rule) => [rule.scope, rule]));
  // 先限定组织与可选产品，再按规则生成完整桶键，利用主键查当前窗口。
  const rows = await prisma.$queryRawUnsafe<BucketRow[]>(
    `WITH targets AS (
       SELECT 'org' AS kind, $1::uuid AS target_id, '组织级' AS target, 'e' AS prefix
       UNION ALL
       SELECT 'product', id, name, 'p' FROM products
       WHERE organization_id = $1::uuid AND ($2::uuid IS NULL OR id = $2::uuid)
     )
     SELECT t.kind, t.target_id, t.target, s.scope, b.count, b.window_start, b.expires_at
     FROM targets t CROSS JOIN unnest($3::text[]) AS s(scope)
     JOIN rate_limit_buckets b ON b.bucket_key = $4::text || ':' || t.prefix || ':' || t.target_id::text || ':' || s.scope
     WHERE b.expires_at > now()`,
    organizationId,
    productId,
    [...byScope.keys()],
    config.deploymentEnv,
  );

  const items = rows
    .map((row) => {
      const { limit, windowSeconds } = byScope.get(row.scope)!;
      const used = Number(row.count);
      const ratio = Math.round((used / limit) * 10_000) / 10_000;
      return {
        scope: row.scope,
        kind: row.kind,
        target: row.target,
        targetId: row.target_id,
        limit,
        windowSeconds,
        used,
        remaining: Math.max(0, limit - used),
        usedRatio: ratio,
        level: ratio >= QUOTA_CRITICAL_RATIO ? "critical" : ratio >= QUOTA_WARN_RATIO ? "warn" : "ok",
        resetSeconds: Math.max(0, Math.ceil((row.expires_at.getTime() - Date.now()) / 1000)),
        windowStart: row.window_start.toISOString(),
      };
    })
    .sort((a, b) => b.usedRatio - a.usedRatio || a.scope.localeCompare(b.scope))
    .slice(0, 40);

  const hottest = items[0] ?? null;
  return {
    items,
    // 顶部卡片只关心「最紧的那一个桶」，让开发者一眼看到离 429 还有多远。
    hottest: hottest
      ? { scope: hottest.scope, target: hottest.target, usedRatio: hottest.usedRatio, level: hottest.level }
      : null,
    rules,
  };
}
