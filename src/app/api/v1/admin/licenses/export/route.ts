import type { NextRequest } from "next/server";
import { withAdmin } from "@/lib/auth/guard";
import { queryLicenseExport, readLicenseFilters } from "@/lib/services/license-list";
import { writeAudit } from "@/lib/domain/audit";

function csvCell(value: unknown): string {
  const text = value === null || value === undefined ? "" : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/**
 * 导出当前筛选结果（规格 15.6）。
 * 安全约定：只导出脱敏兑换码（••••-XXXX），导出动作本身写审计。
 */
export async function GET(req: NextRequest) {
  return withAdmin(req, "license:read", async ({ session, requestId, ip, userAgent }) => {
    const filters = readLicenseFilters(new URL(req.url).searchParams);
    const collected = await queryLicenseExport(session.organization.id, filters);

    const header = [
      "license_id",
      "product",
      "customer",
      "admin_status",
      "effective_status",
      "duration_unit",
      "duration_value",
      "starts_at",
      "expires_at",
      "max_devices",
      "active_devices",
      "activation_count",
      "max_activation_count",
      "key_mask",
      "created_at",
    ];
    const lines = collected.map((row) =>
      [
        row.id,
        row.product.name,
        row.customer.name,
        row.adminStatus,
        row.effective.status,
        row.duration.unit,
        row.duration.value,
        row.startsAt,
        row.expiresAt,
        row.maxDevices,
        row.activeDevices,
        row.activationCount,
        row.maxActivationCount,
        row.keyMask,
        row.createdAt,
      ]
        .map(csvCell)
        .join(","),
    );
    const csv = "\ufeff" + [header.join(","), ...lines].join("\n");

    await writeAudit({
      organizationId: session.organization.id,
      actorType: "admin",
      actorId: session.user.id,
      action: "license.export",
      resourceType: "license",
      resourceId: null,
      after: { rows: collected.length, filters },
      requestId,
      ip,
      userAgent,
    });

    return new Response(csv, {
      status: 200,
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="licenses-${new Date().toISOString().slice(0, 10)}.csv"`,
        "x-request-id": requestId,
        "cache-control": "no-store",
      },
    });
  });
}
