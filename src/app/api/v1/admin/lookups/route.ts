import type { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { withAdmin } from "@/lib/auth/guard";
import { ApiError, okResponse } from "@/lib/http/api";
import { planFeatureValues } from "@/lib/domain/plan-feature-values";
import { lookupVisibility } from "@/lib/domain/lookup-permissions";
import { z } from "zod";

/** 表单下拉数据：签发授权/创建套餐/创建凭证共用一次请求，避免页面重复拉取。 */
export async function GET(req: NextRequest) {
  return withAdmin(req, null, async ({ session, requestId }) => {
    const organizationId = session.organization.id;
    const visibility = lookupVisibility(session.permissions);
    if (!visibility.any) {
      throw new ApiError(403, "FORBIDDEN", "当前角色没有读取此类下拉数据的权限");
    }
    const requestedCustomerId = req.nextUrl.searchParams.get("customerId");
    const parsedCustomerId = requestedCustomerId ? z.string().uuid().safeParse(requestedCustomerId) : null;
    const customerId = parsedCustomerId?.success ? parsedCustomerId.data : null;
    const customerWhere = { organization_id: organizationId, status: "active" as const };
    const [products, customers, requestedCustomer, plans, features] = await Promise.all([
      visibility.products ? prisma.products.findMany({
        where: { organization_id: organizationId },
        select: { id: true, code: true, name: true, product_type: true, status: true },
        orderBy: { name: "asc" },
      }) : Promise.resolve([]),
      visibility.customers ? prisma.customers.findMany({
        where: customerWhere,
        select: { id: true, name: true, email: true, customer_code: true },
        orderBy: { name: "asc" },
        take: 500,
      }) : Promise.resolve([]),
      visibility.customers && customerId
        ? prisma.customers.findFirst({
            where: { id: customerId, organization_id: organizationId, status: "active" },
            select: { id: true, name: true, email: true, customer_code: true },
          })
        : Promise.resolve(null),
      visibility.plans ? prisma.plans.findMany({
        where: { organization_id: organizationId, status: "active" },
        select: {
          id: true,
          code: true,
          name: true,
          product_id: true,
          duration_unit: true,
          duration_value: true,
          max_devices: true,
          max_activation_count: true,
          max_subjects: true,
          start_policy: true,
          activation_deadline_days: true,
          offline_allowed: true,
          offline_grace_seconds: true,
          refund_activation_on_release: true,
          default_features: true,
          plan_features: { select: { feature_code: true, feature_value: true } },
        },
        orderBy: { name: "asc" },
      }) : Promise.resolve([]),
      visibility.features ? prisma.product_features.findMany({
        where: { organization_id: organizationId, status: "active" },
        select: { id: true, product_id: true, code: true, name: true, value_type: true, default_value: true },
        orderBy: { code: "asc" },
      }) : Promise.resolve([]),
    ]);

    return okResponse(
      {
        products: products.map((row) => ({
          id: row.id,
          code: row.code,
          name: row.name,
          type: row.product_type,
          status: row.status,
        })),
        customers: requestedCustomer && !customers.some((customer) => customer.id === requestedCustomer.id)
          ? [...customers, requestedCustomer]
          : customers,
        plans: plans.map((row) => ({
          id: row.id,
          code: row.code,
          name: row.name,
          productId: row.product_id,
          duration: { unit: row.duration_unit, value: row.duration_value },
          maxDevices: row.max_devices,
          maxActivationCount: row.max_activation_count,
          maxSubjects: row.max_subjects,
          startPolicy: row.start_policy,
          activationDeadlineDays: row.activation_deadline_days,
          offlineAllowed: row.offline_allowed,
          offlineGraceSeconds: row.offline_grace_seconds,
          refundActivationOnRelease: row.refund_activation_on_release,
          defaultFeatures: planFeatureValues(row.default_features, row.plan_features),
        })),
        features: features.map((row) => ({
          id: row.id,
          productId: row.product_id,
          code: row.code,
          name: row.name,
          valueType: row.value_type,
          defaultValue: row.default_value,
        })),
      },
      requestId,
    );
  });
}
