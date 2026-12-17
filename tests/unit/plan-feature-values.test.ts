import { describe, expect, it } from "vitest";
import { planFeatureValues } from "@/lib/domain/plan-feature-values";

describe("plan feature defaults", () => {
  it("merges relational feature values over JSON defaults", () => {
    expect(
      planFeatureValues(
        { export: false, seats: 5 },
        [
          { feature_code: "export", feature_value: true },
          { feature_code: "sso", feature_value: "enabled" },
        ],
      ),
    ).toEqual({ export: true, seats: 5, sso: "enabled" });
  });

  it("ignores non-object JSON defaults and keeps relational overrides", () => {
    expect(planFeatureValues(null, [{ feature_code: "export", feature_value: true }])).toEqual({ export: true });
  });
});
