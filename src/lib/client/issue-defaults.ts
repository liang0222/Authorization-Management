import type { Lookups } from "@/lib/types";

type Plan = Lookups["plans"][number];

/** datetime-local expects the administrator's local wall clock, without a timezone suffix. */
export function activationDeadlineInput(days: number | null, now = new Date()): string {
  if (days === null || !Number.isInteger(days) || days < 0) return "";
  const deadline = new Date(now.getTime() + days * 86400000);
  if (!Number.isFinite(deadline.getTime())) return "";
  return new Date(deadline.getTime() - deadline.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

export function resolveIssueDefaults(
  requested: { productId?: string; customerId?: string; planId?: string },
  lookups: Pick<Lookups, "products" | "customers" | "plans">,
): { productId: string; customerId: string; plan: Plan | null } {
  const product = lookups.products.find(
    (item) => item.id === requested.productId && item.status === "active",
  );
  const customer = lookups.customers.find((item) => item.id === requested.customerId);
  const requestedPlan = lookups.plans.find((item) => item.id === requested.planId);
  const planProduct = lookups.products.find((item) => item.id === requestedPlan?.productId && item.status === "active");
  const plan = requestedPlan && planProduct && (!requested.productId || requestedPlan.productId === product?.id)
    ? requestedPlan
    : null;

  return {
    productId: plan?.productId ?? product?.id ?? "",
    customerId: customer?.id ?? "",
    plan,
  };
}
