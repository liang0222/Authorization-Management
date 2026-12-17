import type { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { withAdmin } from "@/lib/auth/guard";
import { ApiError, okResponse } from "@/lib/http/api";
import { lookupVisibility } from "@/lib/domain/lookup-permissions";

const customerSelect = { id: true, name: true, email: true, customer_code: true } as const;

/** Search only customer choices, so typing does not reload products, plans, or features. */
export async function GET(req: NextRequest) {
  return withAdmin(req, null, async ({ session, requestId }) => {
    if (!lookupVisibility(session.permissions).customers) {
      throw new ApiError(403, "FORBIDDEN", "当前角色缺少客户读取或授权签发权限");
    }
    const rawQuery = req.nextUrl.searchParams.get("q") ?? "";
    if (rawQuery.length > 80) {
      throw new ApiError(400, "INVALID_REQUEST", "客户搜索词最多 80 个字符");
    }
    const query = rawQuery.trim();
    const rawCustomerId = req.nextUrl.searchParams.get("customerId");
    const customerId = rawCustomerId ? z.string().uuid().safeParse(rawCustomerId) : null;
    if (customerId && !customerId.success) {
      throw new ApiError(400, "INVALID_REQUEST", "customerId 必须是有效 UUID");
    }

    const organizationId = session.organization.id;
    const [matches, selected] = await Promise.all([
      query
        ? prisma.customers.findMany({
            where: {
              organization_id: organizationId,
              status: "active",
              OR: [
                { name: { contains: query, mode: "insensitive" } },
                { email: { contains: query, mode: "insensitive" } },
                { customer_code: { contains: query, mode: "insensitive" } },
              ],
            },
            select: customerSelect,
            orderBy: { name: "asc" },
            take: 50,
          })
        : Promise.resolve([]),
      customerId?.success
        ? prisma.customers.findFirst({
            where: { id: customerId.data, organization_id: organizationId, status: "active" },
            select: customerSelect,
          })
        : Promise.resolve(null),
    ]);

    return okResponse(
      {
        items: selected && !matches.some((row) => row.id === selected.id)
          ? [selected, ...matches]
          : matches,
      },
      requestId,
    );
  });
}
