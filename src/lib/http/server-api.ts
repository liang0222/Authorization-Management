import type { NextRequest } from "next/server";
import { ApiError, requestMeta, toErrorResponse } from "@/lib/http/api";
import { recordVerification } from "@/lib/domain/audit";
import { authenticateServerAssertion, SERVER_ASSERTION_TYPE, type ServerIdentity } from "@/lib/services/server-auth";
import { looksLikeServerToken, verifyServerToken } from "@/lib/services/server-token";
import { enforceRateLimit, ruleForRoute } from "@/lib/services/rate-limit-store";

/**
 * 服务端可信调用的统一入口（规格 4.12 / 27.4）。
 *
 * 与 `withPublic` 的差别：
 * - 认证支持私钥签名断言（private_key_jwt）或 OAuth 服务端访问令牌，不认 X-Client-ID。
 * - 断言可以放在请求体（`client_assertion`）或 `Authorization: Bearer` 里；
 *   Bearer 中带 `token_use: server_access` 的 JWT 会先走 access-token 验签。
 * - 同样写验证日志、同样分层限流。
 */
export interface ServerScope {
  identity: ServerIdentity;
  /** Scopes carried by a server access token; null for a directly authenticated assertion. */
  tokenScopes: string[] | null;
  requestId: string;
  ip: string | null;
  method: string;
}

export async function withServerAssertion(
  req: NextRequest,
  handler: (scope: ServerScope) => Promise<Response>,
): Promise<Response> {
  const meta = requestMeta(req);
  const startedAt = performance.now();
  let identity: ServerIdentity | null = null;
  let status = 500;
  let errorCode: string | null = null;
  try {
    const bearer = bearerToken(req);
    let tokenScopes: string[] | null = null;
    if (bearer && looksLikeServerToken(bearer)) {
      const verification = await verifyServerToken(bearer);
      if (!verification.ok) {
        throw new ApiError(401, "CLIENT_AUTH_FAILED", "服务端访问令牌无效或已过期");
      }
      identity = verification.identity;
      tokenScopes = verification.claims.scope;
    } else {
      const { assertion, assertionType } = await readAssertion(req);
      identity = await authenticateServerAssertion({ assertion, assertionType });
    }

    const rule = ruleForRoute(new URL(req.url).pathname);
    const limit = await enforceRateLimit({
      rule,
      organizationId: identity.organizationId,
      productId: identity.productId,
      ip: meta.ip,
    });

    const response = await handler({
      identity,
      tokenScopes,
      requestId: meta.requestId,
      ip: meta.ip,
      method: meta.method,
    });
    status = response.status;
    const headers = new Headers(response.headers);
    headers.set("ratelimit-limit", String(limit.limit));
    headers.set("ratelimit-remaining", String(limit.remaining));
    headers.set("ratelimit-reset", String(limit.resetSeconds));
    return new Response(response.body, { status, headers });
  } catch (error) {
    const response = toErrorResponse(error, meta.requestId);
    status = response.status;
    if (error instanceof ApiError) errorCode = error.code;
    return response;
  } finally {
    void recordVerification({
      organizationId: identity?.organizationId ?? null,
      productId: identity?.productId ?? null,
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
 * 从 Authorization: Bearer 或请求体读取 private_key_jwt 断言。
 * 请求体只能读一次，这里用 clone() 读副本，业务 handler 仍能正常 `req.json()`。
 */
async function readAssertion(
  req: NextRequest,
): Promise<{ assertion: string | null; assertionType: string | null }> {
  const token = bearerToken(req);
  if (token && token.split(".").length === 3) {
    return { assertion: token, assertionType: SERVER_ASSERTION_TYPE };
  }
  const cloned = req.clone();
  let body: { client_assertion?: unknown; client_assertion_type?: unknown } = {};
  try {
    body = (await cloned.json()) as typeof body;
  } catch {
    body = {};
  }
  const assertion = typeof body.client_assertion === "string" ? body.client_assertion : null;
  const assertionType =
    typeof body.client_assertion_type === "string" ? body.client_assertion_type : null;
  return { assertion, assertionType };
}

function bearerToken(req: NextRequest): string | null {
  const authorization = req.headers.get("authorization");
  const match = authorization?.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}
