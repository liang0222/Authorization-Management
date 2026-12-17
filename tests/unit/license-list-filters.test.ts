import { beforeEach, describe, expect, it, vi } from "vitest";

const { queryRaw } = vi.hoisted(() => ({ queryRaw: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { $queryRawUnsafe: queryRaw } }));
vi.mock("@/lib/services/licenses", () => ({ mapLicenseRow: vi.fn() }));

import { queryLicenseExport, queryLicenses, readLicenseFilters } from "@/lib/services/license-list";
import { ApiError } from "@/lib/http/api";

const orgId = "00000000-0000-4000-8000-000000000001";
const productId = "00000000-0000-4000-8000-000000000002";
const customerId = "00000000-0000-4000-8000-000000000003";
const planId = "00000000-0000-4000-8000-000000000004";

beforeEach(() => {
  queryRaw.mockReset();
  queryRaw.mockResolvedValue([]);
});

describe("license list and export filters", () => {
  it("reads customer and plan filters alongside the product", () => {
    const filters = readLicenseFilters(new URLSearchParams({ productId, customerId, planId }));
    expect(filters).toMatchObject({ productId, customerId, planId });
  });

  it("uses all three filters in parameterized list SQL", async () => {
    const filters = readLicenseFilters(new URLSearchParams({ productId, customerId, planId }));
    await queryLicenses(orgId, { ...filters, page: 1, pageSize: 20 });
    const [sql, ...args] = queryRaw.mock.calls[0];
    expect(sql).toContain("l.organization_id = $1::uuid");
    expect(sql).toContain("l.product_id = $2::uuid");
    expect(sql).toContain("l.customer_id = $3::uuid");
    expect(sql).toContain("l.plan_id = $4::uuid");
    expect(args).toEqual([orgId, productId, customerId, planId, 20, 0]);
  });

  it("rejects malformed UUID filters before querying the database", () => {
    const hostilePlan = "' OR true --";
    expect(() => readLicenseFilters(new URLSearchParams({ customerId, planId: hostilePlan }))).toThrow(ApiError);
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it("validates status and date filters before querying, and includes a date-only end day", async () => {
    expect(() => readLicenseFilters(new URLSearchParams({ effectiveStatus: "unknown" }))).toThrow(ApiError);
    expect(() => readLicenseFilters(new URLSearchParams({ adminStatus: "unknown" }))).toThrow(ApiError);
    expect(() => readLicenseFilters(new URLSearchParams({ createdFrom: "2026-02-30" }))).toThrow(ApiError);
    expect(() => readLicenseFilters(new URLSearchParams({ createdFrom: "2026-02-30T00:00:00Z" }))).toThrow(ApiError);
    expect(() => readLicenseFilters(new URLSearchParams({ createdFrom: "2026-02-28T00:00:00.123456Z" })))
      .toThrow("最多支持毫秒精度");
    expect(() => readLicenseFilters(new URLSearchParams({ createdTo: "2026-02-28T00:00:00.123456Z" })))
      .toThrow("最多支持毫秒精度");
    expect(readLicenseFilters(new URLSearchParams({ createdFrom: "2026-02-28T00:00:00.123Z" })).createdFrom)
      .toBe("2026-02-28T00:00:00.123Z");
    expect(() => readLicenseFilters(new URLSearchParams({ expiringInDays: "Infinity" }))).toThrow(ApiError);

    const filters = readLicenseFilters(new URLSearchParams({ createdFrom: "2026-12-01", createdTo: "2026-12-17" }));
    expect(filters).toMatchObject({
      createdFrom: "2026-12-01T00:00:00.000Z",
      createdTo: "2026-12-18T00:00:00.000Z",
      createdToExclusive: true,
    });
    await queryLicenses(orgId, { ...filters, page: 1, pageSize: 20 });
    const [sql, ...args] = queryRaw.mock.calls[0];
    expect(sql).toContain("l.created_at >= $2::timestamptz");
    expect(sql).toContain("l.created_at < $3::timestamptz");
    expect(args).toEqual([orgId, "2026-12-01T00:00:00.000Z", "2026-12-18T00:00:00.000Z", 20, 0]);
  });

  it("applies identical valid filters to CSV export", async () => {
    const filters = readLicenseFilters(new URLSearchParams({ customerId, planId }));
    await queryLicenseExport(orgId, filters);
    const [sql, ...args] = queryRaw.mock.calls[0];
    expect(sql).toContain("l.customer_id = $2::uuid");
    expect(sql).toContain("l.plan_id = $3::uuid");
    expect(args).toEqual([orgId, customerId, planId, 5000, 0]);
  });

  it("includes customer and plan filters in the count for an out-of-range page", async () => {
    queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([{ total: BigInt(0) }]);
    const filters = readLicenseFilters(new URLSearchParams({ customerId, planId }));
    const result = await queryLicenses(orgId, { ...filters, page: 2, pageSize: 20 });
    const [sql, ...args] = queryRaw.mock.calls[1];
    expect(sql).toContain("l.customer_id = $2::uuid");
    expect(sql).toContain("l.plan_id = $3::uuid");
    expect(args).toEqual([orgId, customerId, planId]);
    expect(result.total).toBe(0);
  });
});
