import { createHmac, randomBytes } from "node:crypto";
import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/db";
import { openSecret } from "@/lib/auth/secretbox";
import { config } from "@/lib/config";
import { safePostJson } from "@/lib/domain/outbound-http";

const REQUEST_TIMEOUT_MS = 10_000;
const CLAIM_DURATION_MS = 30_000;
const MAX_CONCURRENCY = 4;
/** 第 1 到第 5 次失败的等待时间，第 6 次失败进入死信。 */
const BACKOFF_SECONDS = [30, 120, 480, 1920, 7200];
const MAX_ATTEMPTS = BACKOFF_SECONDS.length + 1;

export interface DispatchSummary {
  claimed: number;
  succeeded: number;
  failed: number;
  dead: number;
}

interface ClaimedDelivery {
  id: string;
  event_id: string;
  event_type: string;
  payload: unknown;
  attempt_count: number;
  next_attempt_at: Date;
  url: string;
  secret_enc: string | null;
  endpoint_status: string;
}

function signatureFor(secret: string, timestamp: string, body: string): string {
  return `v1=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

/**
 * delivering 期间用 next_attempt_at 记录领取期限。进程中断后，将超时视作该次投递失败，
 * 按领取时刻计算剩余退避时间。旧版本留下的空期限或已过期记录也能重新入队。
 */
async function recoverExpiredDeliveries(limit: number) {
  const now = new Date();
  const expired = await prisma.webhook_deliveries.findMany({
    where: {
      status: "delivering",
      OR: [{ next_attempt_at: null }, { next_attempt_at: { lte: now } }],
    },
    orderBy: { next_attempt_at: "asc" },
    select: { id: true, attempt_count: true, next_attempt_at: true },
    take: limit,
  });
  await Promise.all(expired.map((row) => {
    const exhausted = row.attempt_count >= MAX_ATTEMPTS;
    const backoff = BACKOFF_SECONDS[row.attempt_count - 1] ?? 0;
    const retryAt = row.next_attempt_at && new Date(row.next_attempt_at.getTime() - CLAIM_DURATION_MS + backoff * 1000);
    return prisma.webhook_deliveries.updateMany({
      where: {
        id: row.id,
        status: "delivering",
        attempt_count: row.attempt_count,
        next_attempt_at: row.next_attempt_at ? { lte: now } : null,
      },
      data: {
        status: exhausted ? "dead" : "pending",
        next_attempt_at: exhausted ? null : retryAt,
        response_status: null,
        last_error: "delivery_interrupted",
      },
    });
  }));
}

/** 只领取本轮能立即发送的条目，一次原子更新同时取得本次序号和端点信息。 */
async function claimBatch(limit: number, deliveryId?: string): Promise<ClaimedDelivery[]> {
  const target = deliveryId ? Prisma.sql`AND id = ${deliveryId}::uuid` : Prisma.empty;
  return prisma.$queryRaw<ClaimedDelivery[]>`
    UPDATE webhook_deliveries d
    SET status = 'delivering', attempt_count = d.attempt_count + 1,
        next_attempt_at = ${new Date(Date.now() + CLAIM_DURATION_MS)}
    FROM (
      SELECT id FROM webhook_deliveries
      WHERE status = 'pending'
        AND (next_attempt_at IS NULL OR next_attempt_at <= now())
        ${target}
      ORDER BY created_at, id
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    ) AS due, webhook_endpoints e
    WHERE d.id = due.id AND d.endpoint_id = e.id
    RETURNING d.id, d.event_id, d.event_type, d.payload, d.attempt_count, d.next_attempt_at,
              e.url, e.secret_enc, e.status::text AS endpoint_status
  `;
}

/** 旧请求可能在超时恢复后才返回，只有持有本次领取记录的进程可以写结果。 */
async function finishDelivery(
  delivery: ClaimedDelivery,
  status: "succeeded" | "dead" | "pending",
  responseStatus: number | null,
  error: string | null,
): Promise<TestDeliveryResult["outcome"]> {
  const result = await prisma.webhook_deliveries.updateMany({
    where: {
      id: delivery.id,
      status: "delivering",
      attempt_count: delivery.attempt_count,
      next_attempt_at: delivery.next_attempt_at,
    },
    data: {
      status,
      response_status: responseStatus,
      last_error: error?.slice(0, 500) ?? null,
      delivered_at: status === "succeeded" ? new Date() : null,
      next_attempt_at: status === "pending" ? new Date(Date.now() + BACKOFF_SECONDS[delivery.attempt_count - 1] * 1000) : null,
    },
  });
  if (!result.count) return "skipped";
  return status === "pending" ? "failed" : status;
}

async function deliverOne(delivery: ClaimedDelivery): Promise<TestDeliveryResult["outcome"]> {
  if (delivery.next_attempt_at.getTime() <= Date.now()) return "skipped";
  if (delivery.endpoint_status !== "active") {
    return finishDelivery(delivery, "dead", null, `endpoint_${delivery.endpoint_status}`);
  }
  if (!delivery.secret_enc) return finishDelivery(delivery, "dead", null, "missing_secret");

  const body = JSON.stringify(delivery.payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  let secret: string;
  try {
    secret = openSecret(delivery.secret_enc);
  } catch {
    return finishDelivery(delivery, "dead", null, "secret_decrypt_failed");
  }

  const result = await safePostJson({
    url: delivery.url,
    body,
    headers: {
      "content-type": "application/json",
      "user-agent": "ziming-license-webhook/1.5",
      "x-license-event-id": delivery.event_id,
      "x-license-event-type": delivery.event_type,
      "x-license-timestamp": timestamp,
      "x-license-signature": signatureFor(secret, timestamp, body),
    },
    timeoutMs: REQUEST_TIMEOUT_MS,
    policy: { allowHttpLoopback: config.deploymentEnv !== "production" },
  }).catch(() => ({ status: null, error: "request_failed" }));
  const status = result.status;
  if (status !== null && status >= 200 && status < 300) {
    return finishDelivery(delivery, "succeeded", status, null);
  }
  const error = result.error ?? `HTTP ${status}`;
  const blocked = error.startsWith("blocked_url:") || error === "blocked_address";
  const retryable = !blocked && (status === null || status >= 500 || status === 429);
  const retry = retryable && delivery.attempt_count < MAX_ATTEMPTS;
  return finishDelivery(delivery, retry ? "pending" : "dead", status, error);
}

/**
 * 测试投递（规格 27.19「Webhook 配置 / 投递日志 / 重试死信」的联调入口）。
 *
 * 与真实事件的差别：
 * - 事件类型固定 `webhook.test`，不参与 event_types 订阅过滤，因此哪怕端点没订阅任何
 *   业务事件也能收到一条测试消息；
 * - 立即投递一次并同步返回结果（HTTP 状态码、耗时、错误），管理员不用等 worker 的 5s 轮询
 *   —— 联调时最需要的是「现在到底通不通」；
 * - 失败按同样规则落库（4xx/SSRF 拦截直接 dead，5xx/网络错误留在 pending 走退避），
 *   这样投递记录页能看到这条测试的真实轨迹。
 */
export interface TestDeliveryResult {
  deliveryId: string;
  eventId: string;
  outcome: "succeeded" | "failed" | "dead" | "skipped";
  responseStatus: number | null;
  error: string | null;
  durationMs: number;
}

export async function deliverTestEvent(
  endpointId: string,
  organizationId: string,
): Promise<TestDeliveryResult> {
  const endpoint = await prisma.webhook_endpoints.findFirst({
    where: { id: endpointId, organization_id: organizationId },
    select: { id: true, url: true, secret_enc: true, status: true },
  });
  if (!endpoint) throw new Error("endpoint_not_found");

  const eventId = `evt_test_${randomBytes(8).toString("hex")}`;
  const payload = {
    event_id: eventId,
    event_type: "webhook.test",
    occurred_at: new Date().toISOString(),
    api_version: "v1",
    data: {
      message: "这是一条测试事件，由管理后台手动触发，可安全忽略。",
      endpoint_id: endpoint.id,
    },
  };

  const expiresAt = new Date(Date.now() + CLAIM_DURATION_MS);
  const created = await prisma.webhook_deliveries.create({
    data: {
      endpoint_id: endpoint.id,
      event_id: eventId,
      event_type: "webhook.test",
      payload: payload as never,
      status: "delivering",
      attempt_count: 1,
      next_attempt_at: expiresAt,
    },
    select: { id: true, attempt_count: true },
  });

  const started = Date.now();
  const outcome = await deliverOne({
    id: created.id,
    event_id: eventId,
    event_type: "webhook.test",
    payload,
    attempt_count: created.attempt_count,
    next_attempt_at: expiresAt,
    url: endpoint.url,
    secret_enc: endpoint.secret_enc,
    endpoint_status: endpoint.status,
  });

  const row = await prisma.webhook_deliveries.findUnique({
    where: { id: created.id },
    select: { response_status: true, last_error: true },
  });

  return {
    deliveryId: created.id,
    eventId,
    outcome,
    responseStatus: row?.response_status ?? null,
    error: row?.last_error ?? null,
    durationMs: Date.now() - started,
  };
}

/** 只在有发送位置时领取下一组，避免长批次中排队等待的任务先过期。 */
export async function dispatchDueWebhooks(limit = 20, deliveryId?: string): Promise<DispatchSummary> {
  const summary: DispatchSummary = { claimed: 0, succeeded: 0, failed: 0, dead: 0 };
  if (!deliveryId) await recoverExpiredDeliveries(limit);
  while (summary.claimed < limit) {
    const size = Math.min(MAX_CONCURRENCY, limit - summary.claimed);
    const batch = await claimBatch(size, deliveryId);
    summary.claimed += batch.length;
    const outcomes = await Promise.all(batch.map(deliverOne));
    for (const outcome of outcomes) {
      if (outcome !== "skipped") summary[outcome] += 1;
    }
    if (batch.length < size || deliveryId) break;
  }
  return summary;
}

/** 手动重放只恢复待投递状态，真正领取任务时才累计一次。 */
export async function requeueDelivery(deliveryId: string, organizationId: string, expectedAttempt?: number) {
  const [updated] = await prisma.webhook_deliveries.updateManyAndReturn({
    where: {
      id: deliveryId,
      webhook_endpoints: { organization_id: organizationId, status: { not: "archived" } },
      status: { in: ["dead", "failed"] },
      attempt_count: expectedAttempt,
    },
    data: { status: "pending", next_attempt_at: null, last_error: null, response_status: null },
  });
  return updated ?? null;
}

/**
 * 启动常驻投递循环。由 `src/instrumentation.ts` 在进程启动时调用一次。
 *
 * 轮询间隔可用 `WEBHOOK_WORKER_INTERVAL_MS` 调整；`DISABLE_WEBHOOK_WORKER=true` 可整体关闭
 * （多实例部署时只让一个实例投递，其余关掉即可，领取逻辑本身也是互斥的）。
 */
export function startWebhookWorker(): void {
  const intervalMs = Number(process.env.WEBHOOK_WORKER_INTERVAL_MS ?? 5_000);

  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const summary = await dispatchDueWebhooks(20);
      if (summary.claimed > 0) {
        console.log(
          `[webhook] claimed=${summary.claimed} ok=${summary.succeeded} retry=${summary.failed} dead=${summary.dead}`,
        );
      }
    } catch (error) {
      // 投递器不能因为一次失败就退出：下一轮继续。
      console.error("[webhook] dispatch cycle failed", error);
    } finally {
      running = false;
    }
  };

  setInterval(() => void tick(), intervalMs);
  // 启动时立刻来一轮，避免冷启动后要等一个完整周期。
  setTimeout(() => void tick(), 1_000);
  console.log(`[webhook] dispatcher started, interval=${intervalMs}ms`);
}
