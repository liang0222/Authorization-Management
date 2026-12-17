export interface LookupVisibility {
  products: boolean;
  customers: boolean;
  plans: boolean;
  features: boolean;
  any: boolean;
}

function hasAny(permissions: ReadonlySet<string>, candidates: readonly string[]): boolean {
  return candidates.some((permission) => permissions.has(permission));
}

/** Keep the shared lookup response within the caller's existing RBAC grants. */
export function lookupVisibility(permissions: ReadonlySet<string>): LookupVisibility {
  const products = hasAny(permissions, [
    "product:read", "product:write",
    "feature:read", "feature:write",
    "plan:read", "plan:write",
    "license:read", "license:issue",
    "activation:read",
    "credential:read", "credential:write",
    "webhook:read", "webhook:write",
    "verification:read",
    "signingkey:read", "signingkey:write",
  ]);
  const customers = hasAny(permissions, ["customer:read", "customer:write", "license:read", "license:issue"]);
  const plans = hasAny(permissions, ["plan:read", "plan:write", "license:read", "license:issue"]);
  const features = hasAny(permissions, [
    "feature:read", "feature:write", "plan:write", "license:read", "license:issue",
  ]);

  return { products, customers, plans, features, any: products || customers || plans || features };
}
