import { describe, expect, it } from "vitest";
import { activationDeadlineInput, resolveIssueDefaults } from "@/lib/client/issue-defaults";
import type { Lookups } from "@/lib/types";

const lookups: Lookups = {
  products: [
    { id: "p1", code: "first", name: "First", type: "desktop", status: "active" },
    { id: "p2", code: "second", name: "Second", type: "desktop", status: "active" },
    { id: "disabled", code: "disabled", name: "Disabled", type: "desktop", status: "disabled" },
  ],
  customers: [{ id: "c1", name: "Customer", email: null, customer_code: null }],
  plans: [{
    id: "plan1", code: "first", name: "First plan", productId: "p1",
    duration: { unit: "month", value: 12 }, maxDevices: 5, maxActivationCount: 20,
    maxSubjects: null, startPolicy: "on_first_activation", activationDeadlineDays: null,
    offlineAllowed: true, offlineGraceSeconds: 86400, refundActivationOnRelease: false, defaultFeatures: {},
  }],
  features: [],
};

describe("resolveIssueDefaults", () => {
  it("preselects a valid product, customer and matching plan", () => {
    expect(resolveIssueDefaults({ productId: "p1", customerId: "c1", planId: "plan1" }, lookups)).toEqual({
      productId: "p1", customerId: "c1", plan: lookups.plans[0],
    });
  });

  it("derives the product from a valid plan when only a plan is requested", () => {
    expect(resolveIssueDefaults({ planId: "plan1" }, lookups).productId).toBe("p1");
  });

  it("does not select a plan for a different product", () => {
    expect(resolveIssueDefaults({ productId: "p2", planId: "plan1" }, lookups)).toEqual({
      productId: "p2", customerId: "", plan: null,
    });
  });

  it.each(["disabled", "missing"])("does not override an invalid requested product %s using a different plan", (productId) => {
    expect(resolveIssueDefaults({ productId, planId: "plan1" }, lookups)).toEqual({ productId: "", customerId: "", plan: null });
  });

  it("ignores missing or inactive defaults", () => {
    expect(resolveIssueDefaults({ productId: "disabled", customerId: "missing", planId: "missing" }, lookups)).toEqual({
      productId: "", customerId: "", plan: null,
    });
  });

  it("rejects a plan whose product is disabled", () => {
    const inactive = { ...lookups, plans: [{ ...lookups.plans[0], productId: "disabled" }] };
    expect(resolveIssueDefaults({ planId: "plan1" }, inactive).plan).toBeNull();
  });
});

describe("activationDeadlineInput", () => {
  it("retains unlimited activation when the plan has no deadline", () => {
    expect(activationDeadlineInput(null)).toBe("");
  });

  it("converts plan days into a local input without changing its instant", () => {
    const now = new Date("2026-12-17T00:00:00.000Z");
    const input = activationDeadlineInput(3, now);
    expect(input).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    expect(new Date(input).getTime()).toBe(now.getTime() + 3 * 86400000);
  });

  it.each([-1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER])("ignores an invalid day offset %s", (days) => {
    expect(activationDeadlineInput(days)).toBe("");
  });
});
