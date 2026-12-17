import { describe, expect, it } from "vitest";
import { lookupVisibility } from "@/lib/domain/lookup-permissions";

describe("lookup visibility", () => {
  it("returns no tenant data to an account without a related permission", () => {
    expect(lookupVisibility(new Set(["dashboard:read"]))).toEqual({
      products: false, customers: false, plans: false, features: false, any: false,
    });
  });

  it("limits customer lookup access to customer and licensing grants", () => {
    expect(lookupVisibility(new Set(["customer:read"]))).toMatchObject({
      products: false, customers: true, plans: false, features: false, any: true,
    });
  });

  it("provides the data required by license issue forms", () => {
    expect(lookupVisibility(new Set(["license:issue"]))).toEqual({
      products: true, customers: true, plans: true, features: true, any: true,
    });
  });

  it("provides product names for signing key management without customer details", () => {
    expect(lookupVisibility(new Set(["signingkey:write"]))).toMatchObject({
      products: true, customers: false, plans: false, features: false, any: true,
    });
  });
});
