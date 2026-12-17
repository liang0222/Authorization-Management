import type { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { ApiError, okResponse, readJson, requestMeta, toErrorResponse } from "@/lib/http/api";
import { hashPassword, passwordPolicyIssues } from "@/lib/auth/password";
import { sha256 } from "@/lib/auth/totp";

const schema = z.object({
  token: z.string().min(20, "重置链接无效"),
  password: z.string().min(1, "请输入新密码"),
});

export async function POST(req: NextRequest) {
  const meta = requestMeta(req);
  try {
    const body = await readJson(req, schema);
    const issues = passwordPolicyIssues(body.password);
    if (issues.length > 0) {
      throw new ApiError(400, "INVALID_REQUEST", issues.join("；"), {
        fieldErrors: { password: issues.join("；") },
      });
    }

    const record = await prisma.password_reset_tokens.findUnique({
      where: { token_hash: sha256(body.token) },
    });
    if (!record || record.used_at || record.expires_at.getTime() <= Date.now()) {
      throw new ApiError(400, "INVALID_REQUEST", "重置链接无效或已过期，请重新申请");
    }

    const passwordHash = await hashPassword(body.password);
    await prisma.$transaction(async (tx) => {
      // 同一用户的不同重置令牌也必须串行消费，避免改密与失效其他令牌互相竞态。
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${record.user_id}::uuid FOR UPDATE`;
      const now = new Date();
      const claimed = await tx.password_reset_tokens.updateMany({
        where: { id: record.id, user_id: record.user_id, used_at: null, expires_at: { gt: now } },
        data: { used_at: now },
      });
      if (claimed.count !== 1) {
        throw new ApiError(400, "INVALID_REQUEST", "重置链接无效或已过期，请重新申请");
      }
      await tx.users.update({ where: { id: record.user_id }, data: { password_hash: passwordHash } });
      // 密码变更与令牌消费、旧会话吊销必须一起提交或一起回滚。
      await tx.admin_sessions.updateMany({
        where: { user_id: record.user_id, revoked_at: null },
        data: { revoked_at: now },
      });
      await tx.password_reset_tokens.updateMany({
        where: { user_id: record.user_id, used_at: null },
        data: { used_at: now },
      });
    });

    return okResponse({ reset: true }, meta.requestId);
  } catch (error) {
    return toErrorResponse(error, meta.requestId);
  }
}
