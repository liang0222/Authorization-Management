import type { NextRequest } from "next/server";
import { ApiError, requestMeta, toErrorResponse } from "@/lib/http/api";
import { recordVerification } from "@/lib/domain/audit";
import { resolvePublicClient, type PublicClient } from "@/lib/services/activations";
import { openSecret, sealSecret } from "@/lib/auth/secretbox";
import { sha256, bytesEqual, toPrismaBytes } from "@/lib/auth/totp";
import { prisma } from "@/lib/db";
import { enforceRateLimit, ruleForRoute } from "@/lib/services/rate-limit-store";

const IDEMPOTENCY_RESPONSE_ENVELOPE = "__idempotency_response_v1";
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60_000;

function sealIdempotencyResponse(body: unknown) {
  return { [IDEMPOTENCY_RESPONSE_ENVELOPE]: sealSecret(JSON.stringify(body)) };
}

function openIdempotencyResponse(body: unknown): unknown {
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const record = body as Record<string, unknown>;
    const entries = Object.entries(record);
    if (entries.length === 1 && entries[0][0] === IDEMPOTENCY_RESPONSE_ENVELOPE) {
      if (typeof entries[0][1] !== "string") {
        throw new ApiError(500, "INTERNAL_ERROR", "幂等响应无法恢复");
      }
      try {
        return JSON.parse(openSecret(entries[0][1]));
      } catch {
        throw new ApiError(500, "INTERNAL_ERROR", "幂等响应无法恢复");
      }
    }
  }

  // Older unexpired rows store the original plain JSON body. Keep them readable
  // until their recorded expiry while the scheduled cleanup removes expired rows.
  return body;
}

/**
 * 公开客户端 API 的统一入口：
 * 认证（X-Client-ID）→ 业务处理 → 写入验证日志（api_request_logs）。
 * 公开接口不返回内部堆栈，错误统一走 4.3 的错误响应包。
 */
export interface PublicScope {
  client: PublicClient;
  requestId: string;
  ip: string | null;
  method: string;
  requestIdHeader: string;
}

export async function withPublic(
  req: NextRequest,
  handler: (scope: PublicScope) => Promise<Response>,
): Promise<Response> {
  const meta = requestMeta(req);
  const startedAt = performance.now();
  let client: PublicClient | null = null;
  let status = 500;
  let errorCode: string | null = null;
  try {
    client = await resolvePublicClient(req.headers.get("x-client-id"));

    // 分层限流：产品维度 + IP 维度 + 端点维度，任一超限即 429（带 Retry-After）。
    // 放在鉴权之后，避免未认证流量把桶打满而影响正常客户端。
    const rule = ruleForRoute(new URL(req.url).pathname);
    const limit = await enforceRateLimit({
      rule,
      organizationId: client.organizationId,
      productId: client.productId,
      ip: meta.ip,
    });

    const response = await handler({
      client,
      requestId: meta.requestId,
      ip: meta.ip,
      method: meta.method,
      requestIdHeader: meta.requestId,
    });
    status = response.status;
    // 成功响应也带上限流快照，客户端可以据此自适应。
    const headers = new Headers(response.headers);
    headers.set("ratelimit-limit", String(limit.limit));
    headers.set("ratelimit-remaining", String(limit.remaining));
    headers.set("ratelimit-reset", String(limit.resetSeconds));
    return new Response(response.body, { status: response.status, headers });
  } catch (error) {
    const response = toErrorResponse(error, meta.requestId);
    status = response.status;
    if (error instanceof ApiError) errorCode = error.code;
    return response;
  } finally {
    void recordVerification({
      organizationId: client?.organizationId ?? null,
      productId: client?.productId ?? null,
      requestId: meta.requestId,
      method: meta.method,
      route: new URL(req.url).pathname,
      status,
      errorCode,
      latencyMs: Math.round(performance.now() - startedAt),
      ip: meta.ip,
    });
  }
}

/**
 * 幂等写操作（规格 4.1 / 4.7）：同 key + 同请求体返回首次响应；同 key 不同请求体返回 409。
 */
export async function withIdempotency(
  req: NextRequest,
  client: PublicClient,
  scope: string,
  rawBody: string,
  handler: () => Promise<Response>,
  requestBinding?: string | null,
): Promise<Response> {
  const key = req.headers.get("idempotency-key");
  const keyLength = key ? Array.from(key).length : 0;
  if (!key || keyLength < 8 || keyLength > 120) {
    throw new ApiError(400, "INVALID_REQUEST", "写操作必须提供 8–120 字符的 Idempotency-Key");
  }
  const requestHash = requestBinding === undefined
    ? sha256(rawBody)
    : sha256(JSON.stringify([rawBody, requestBinding ?? ""]));
  const uniqueKey = {
    product_id: client.productId,
    scope,
    idempotency_key: key,
  };

  // Claim the unique key before entering the handler. The unique constraint
  // acts as the atomic gate preventing duplicate concurrent writes.
  let reservation: Awaited<ReturnType<typeof prisma.idempotency_records.create>> | undefined;
  while (!reservation) {
    const existing = await prisma.idempotency_records.findUnique({
      where: { product_id_scope_idempotency_key: uniqueKey },
    });
    if (existing) {
      const now = new Date();
      if (existing.expires_at.getTime() <= now.getTime()) {
        await prisma.idempotency_records.deleteMany({
          where: { id: existing.id, expires_at: { lte: now } },
        });
        // A concurrent request may have replaced the expired row. Re-read it
        // before claiming so the new reservation is not mistaken for empty.
        continue;
      }

      if (!bytesEqual(existing.request_hash, requestHash)) {
        throw new ApiError(409, "IDEMPOTENCY_CONFLICT", "相同幂等键但请求体不同");
      }
      if (existing.response_body !== null && existing.response_status !== null) {
        const body = openIdempotencyResponse(existing.response_body);
        const requestId =
          body && typeof body === "object" && "request_id" in body && typeof body.request_id === "string"
            ? body.request_id
            : "replayed";
        return Response.json(body, {
          status: existing.response_status,
          headers: {
            "x-request-id": requestId,
            "x-idempotent-replay": "true",
            "cache-control": "no-store",
          },
        });
      }

      throw new ApiError(409, "IDEMPOTENCY_CONFLICT", "相同幂等键的请求仍在处理中，请稍后重试", undefined, {
        "retry-after": "1",
      });
    }

    try {
      reservation = await prisma.idempotency_records.create({
        data: {
          organization_id: client.organizationId,
          product_id: client.productId,
          scope,
          idempotency_key: key,
          request_hash: toPrismaBytes(requestHash),
          expires_at: new Date(Date.now() + IDEMPOTENCY_TTL_MS),
        },
      });
    } catch (error) {
      // Another process may insert between our read and create. Inspect the
      // winner; if there is no row, preserve the original database error.
      const raced = await prisma.idempotency_records.findUnique({
        where: { product_id_scope_idempotency_key: uniqueKey },
      });
      if (!raced) throw error;
    }
  }

  const releaseReservation = async () => {
    try {
      await prisma.idempotency_records.deleteMany({
        where: { id: reservation!.id, response_status: null },
      });
    } catch (error) {
      // Preserve the handler's result or original error; an undeleted marker
      // will fail closed as in-progress until its expiry.
      console.error("[api] failed to release idempotency reservation", error);
    }
  };

  let response: Response;
  try {
    response = await handler();
  } catch (error) {
    await releaseReservation();
    throw error;
  }

  if (!response.ok) {
    await releaseReservation();
    return response;
  }

  const body = await response.clone().json();
  // Keep the reservation if persistence fails: re-running a handler whose
  // side effect committed is less safe than waiting for the reservation TTL.
  await prisma.idempotency_records.update({
    where: { id: reservation.id },
    data: {
      response_status: response.status,
      response_body: sealIdempotencyResponse(body) as never,
    },
  });
  return response;
}

export function bearerToken(req: NextRequest): string | null {
  const header = req.headers.get("authorization");
  if (!header?.startsWith("Bearer ")) return null;
  return header.slice(7).trim();
}
