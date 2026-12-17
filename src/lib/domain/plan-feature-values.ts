export interface PlanFeatureOverride {
  feature_code: string;
  feature_value: unknown;
}

/** Apply the same persisted plan override precedence wherever plan defaults are shown or issued. */
export function planFeatureValues(
  defaults: unknown,
  overrides: readonly PlanFeatureOverride[],
): Record<string, unknown> {
  const values: Record<string, unknown> =
    defaults !== null && typeof defaults === "object" && !Array.isArray(defaults)
      ? { ...(defaults as Record<string, unknown>) }
      : {};
  for (const override of overrides) values[override.feature_code] = override.feature_value;
  return values;
}
