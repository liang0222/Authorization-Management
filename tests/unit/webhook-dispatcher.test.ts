import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST as replay } from "@/app/api/v1/admin/webhook-deliveries/[id]/replay/route";
import { deliverTestEvent, dispatchDueWebhooks } from "@/lib/services/webhook-dispatcher";
import { safePostJson } from "@/lib/domain/outbound-http";
import { toErrorResponse } from "@/lib/http/api";

const db = vi.hoisted(() => ({
  $queryRaw: vi.fn(),
  webhook_endpoints: { findFirst: vi.fn() },
  webhook_deliveries: {
    updateMany: vi.fn(),
    updateManyAndReturn: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(),
  },
}));
vi.mock("@/lib/db", () => ({ prisma: db }));
vi.mock("@/lib/auth/secretbox", () => ({ openSecret: () => "test" }));
vi.mock("@/lib/domain/outbound-http", () => ({ safePostJson: vi.fn() }));
vi.mock("@/lib/domain/audit", () => ({ writeAudit: vi.fn() }));
vi.mock("@/lib/auth/guard", () => ({
  withAdmin: async (_req: NextRequest, permission: string, handler: (scope: object) => Promise<Response>) => {
    expect(permission).toBe("webhook:write");
    return handler({
      session: { organization: { id: "org" }, user: { id: "admin" } },
      requestId: "request",
    }).catch((error) => toErrorResponse(error, "request"));
  },
}));

const deliveries = db.webhook_deliveries;
const send = vi.mocked(safePostJson);
const endpoint = { id: "endpoint", url: "https://example.invalid", secret_enc: "sealed", status: "active" };
const deliveryId = "4bdbd717-9dae-485c-8a85-d507ec64c739";
const now = Date.UTC(2026, 11, 15);

function claimed(attempt: number, id = deliveryId) {
  return {
    id,
    event_id: "event",
    event_type: "license.activated",
    payload: {},
    attempt_count: attempt,
    next_attempt_at: new Date(Date.now() + 30_000),
    url: endpoint.url,
    endpoint_status: endpoint.status,
    secret_enc: endpoint.secret_enc,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  vi.resetAllMocks();
  db.$queryRaw.mockResolvedValue([]);
  deliveries.findMany.mockResolvedValue([]);
  deliveries.updateMany.mockResolvedValue({ count: 1 });
  send.mockResolvedValue({ status: 503, error: null });
});
afterEach(() => { vi.useRealTimers(); });

describe("Webhook 投递", () => {
  it.each([30, 120, 480, 1920, 7200, null].map((delay, index) => ({ attempt: index + 1, delay })))(
    "第 $attempt 次失败后按同一个计数退避或转死信", async ({ attempt, delay }) => {
      const row = claimed(attempt);
      db.$queryRaw.mockResolvedValueOnce([row]);
      const summary = await dispatchDueWebhooks(1);
      expect(summary.claimed).toBe(1);
      expect(summary[delay ? "failed" : "dead"]).toBe(1);
      expect(deliveries.updateMany).toHaveBeenCalledWith({
        where: { id: row.id, status: "delivering", attempt_count: attempt, next_attempt_at: row.next_attempt_at },
        data: expect.objectContaining({
          status: delay ? "pending" : "dead",
          next_attempt_at: delay ? new Date(now + delay * 1000) : null,
        }),
      });
    },
  );

  it("测试消息从第 1 次直接投递，后台轮询不会同时领取", async () => {
    db.webhook_endpoints.findFirst.mockResolvedValue(endpoint);
    deliveries.create.mockResolvedValue({ id: deliveryId, attempt_count: 1 });
    deliveries.findUnique.mockResolvedValue({ response_status: 429, last_error: "HTTP 429" });
    send.mockResolvedValue({ status: 429, error: null });
    const result = await deliverTestEvent(endpoint.id, "org");
    expect(result.outcome).toBe("failed");
    expect(deliveries.create.mock.calls[0][0].data).toMatchObject({
      status: "delivering", attempt_count: 1, next_attempt_at: new Date(now + 30_000),
    });
    expect(deliveries.updateMany.mock.calls[0][0].data.next_attempt_at).toEqual(new Date(now + 30_000));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("中断后恢复旧版空期限和过期记录，第六次中断转死信", async () => {
    const expiredAt = new Date(now - 10_000);
    deliveries.findMany.mockResolvedValue([
      { id: "legacy", attempt_count: 1, next_attempt_at: null },
      { id: "retry", attempt_count: 2, next_attempt_at: expiredAt },
      { id: "exhausted", attempt_count: 6, next_attempt_at: expiredAt },
    ]);
    await dispatchDueWebhooks();
    expect(deliveries.findMany.mock.calls[0][0].where).toEqual({
      status: "delivering", OR: [{ next_attempt_at: null }, { next_attempt_at: { lte: new Date(now) } }],
    });
    const updates = deliveries.updateMany.mock.calls.map(([args]) => args);
    expect(updates[0].data).toMatchObject({ status: "pending", next_attempt_at: null });
    expect(updates[1].data).toMatchObject({ status: "pending", next_attempt_at: new Date(now + 80_000) });
    expect(updates[2].data).toMatchObject({ status: "dead", next_attempt_at: null });
    expect(send).not.toHaveBeenCalled();
  });

  it("旧请求迟到时按领取状态和次数写回，未命中不计成功", async () => {
    const row = claimed(1);
    db.$queryRaw.mockResolvedValue([row]);
    deliveries.updateMany.mockResolvedValue({ count: 0 });
    send.mockResolvedValue({ status: 204, error: null });
    expect(await dispatchDueWebhooks(1)).toEqual({ claimed: 1, succeeded: 0, failed: 0, dead: 0 });
    expect(deliveries.updateMany.mock.calls[0][0].where).toEqual({
      id: row.id, status: "delivering", attempt_count: 1, next_attempt_at: row.next_attempt_at,
    });
  });

  it("慢批次逐组领取并按本次尝试超时重试", async () => {
    db.$queryRaw.mockImplementation(() => Promise.resolve(Array.from({ length: 4 }, (_, i) => claimed(1, String(i)))));
    send.mockImplementation(({ timeoutMs }) => new Promise((resolve) => {
      setTimeout(() => resolve({ status: null, error: "timeout" }), timeoutMs);
    }));
    const run = dispatchDueWebhooks(16);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(db.$queryRaw).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(30_001);
    expect(await run).toEqual({ claimed: 16, succeeded: 0, failed: 16, dead: 0 });
    expect(db.$queryRaw).toHaveBeenCalledTimes(4);
    expect(deliveries.updateMany.mock.lastCall?.[0].data.last_error).toBe("timeout");
  });
});

describe("手动重放", () => {
  const previous = {
    id: deliveryId,
    endpoint_id: endpoint.id,
    event_id: "event",
    event_type: "license.activated",
    status: "dead",
    attempt_count: 6,
    webhook_endpoints: endpoint,
  };
  const requestReplay = () => replay(
    new NextRequest("http://localhost/replay", { method: "POST" }),
    { params: Promise.resolve({ id: deliveryId }) },
  );

  it("仅重放指定投递，沿用事件 ID，入队不加次数", async () => {
    deliveries.findFirst.mockResolvedValue(previous);
    deliveries.updateManyAndReturn.mockResolvedValue([{ ...previous, status: "pending", next_attempt_at: null }]);
    deliveries.findUnique.mockResolvedValue({ status: "succeeded", response_status: 204, attempt_count: 7 });
    db.$queryRaw.mockResolvedValue([claimed(7)]);
    send.mockResolvedValue({ status: 204, error: null });
    const response = await requestReplay();
    const body = await response.json();
    expect(body.data).toMatchObject({ status: "succeeded", attemptCount: 7, nextAttemptAt: null, eventId: "event" });
    const update = deliveries.updateManyAndReturn.mock.calls[0][0];
    expect(update.where).toMatchObject({
      id: deliveryId,
      webhook_endpoints: { organization_id: "org", status: { not: "archived" } },
      status: { in: ["dead", "failed"] },
      attempt_count: 6,
    });
    expect(update.data).not.toHaveProperty("attempt_count");
    expect(db.$queryRaw.mock.calls[0][2].values).toEqual([deliveryId]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].headers["x-license-event-id"]).toBe("event");
  });

  it("并发重放失去领取资格返回冲突", async () => {
    deliveries.findFirst.mockResolvedValue(previous);
    deliveries.updateManyAndReturn.mockResolvedValue([]);
    expect((await requestReplay()).status).toBe(409);
    expect(db.$queryRaw).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});
