import type { NextRequest } from "next/server";
import { z } from "zod";
import { withPublic, withIdempotency, bearerToken } from "@/lib/http/public-api";
import { ApiError, okResponse, PUBLIC_REQUEST_BODY_LIMIT_BYTES, readRequestText } from "@/lib/http/api";
import { verifyActivationToken } from "@/lib/domain/activation-token";
import {
  assertActivationTokenBinding,
  assertRefreshTokenBinding,
  assertPublicClientScope,
  deactivate,
  deactivateWithRefreshToken,
} from "@/lib/services/activations";

const schema = z.object({
  activation_id: z.string().uuid().nullish(),
  refresh_token: z.string().min(16).nullish(),
  reason: z.string().max(500).nullish(),
});

/**
 * POST /api/v1/activations/deactivate（规格 4.9）：客户端主动解绑。
 * 同样兼容两条通道：`refresh_token`（v1.5）或 Bearer（v1.4）。
 * 重复解绑是幂等的：已释放的激活不会再写事件，只回同一结果。
 */
export async function POST(req: NextRequest) {
  const rawBody = await readRequestText(req, PUBLIC_REQUEST_BODY_LIMIT_BYTES);
  return withPublic(req, async ({ client, requestId }) => {
    let body: z.infer<typeof schema> = {};
    if (rawBody.trim().length > 0) {
      try {
        body = schema.parse(JSON.parse(rawBody));
      } catch {
        throw new ApiError(400, "INVALID_REQUEST", "请求体必须是合法 JSON");
      }
    }

    // Authorization and scope checks precede idempotency lookups. Bind Bearer
    // requests too because their proof is not present in the request JSON body.
    await assertPublicClientScope(client, "activation:deactivate");
    const authorization = bearerToken(req);
    if (body.refresh_token) {
      await assertRefreshTokenBinding(client, body.refresh_token);
    } else {
      const verification = verifyActivationToken(authorization);
      if (!verification.ok) {
        throw new ApiError(401, "CLIENT_AUTH_FAILED", "访问令牌无效或已过期");
      }
      await assertActivationTokenBinding(client, verification.payload, {
        scope: "activation:deactivate",
        requireCurrent: false,
      });
    }

    return withIdempotency(
      req,
      client,
      "deactivate",
      rawBody,
      async () => {
        if (body.refresh_token) {
          const result = await deactivateWithRefreshToken(client, body.refresh_token, body.reason ?? null);
          return okResponse(result, requestId);
        }
        const verification = verifyActivationToken(authorization);
        if (!verification.ok) {
          throw new ApiError(401, "CLIENT_AUTH_FAILED", "访问令牌无效或已过期");
        }
        const result = await deactivate(verification.payload, body.reason ?? null);
        return okResponse(result, requestId);
      },
      body.refresh_token ? undefined : authorization,
    );
  });
}
