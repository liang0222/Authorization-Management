import { describe, expect, it } from "vitest";
import { safeAppRedirect } from "@/lib/client/safe-app-redirect";

describe("safeAppRedirect", () => {
  it.each([
    undefined, null, "", "javascript:alert(1)", "https://external.invalid/app",
    "//external.invalid/app", "/\\external.invalid/app", "/application", "/login",
    " /app/licenses", "/app/../../login", "/app/%2e%2e/login",
    "/app/%252e%252e/login", "/app/%2f%2fexternal.invalid",
    "/app/%5cexternal.invalid", "/app/%00", "/app/%0aevil", "/app/%",
    "/app/\nlicenses", "/app/\tlicenses",
  ])("rejects unsafe return destination %s", (value) => {
    expect(safeAppRedirect(value)).toBe("/app/dashboard");
  });

  it.each([
    "/app", "/app/", "/app/licenses",
    "/app/licenses?customerId=123&action=issue#issue",
    "/app/licenses?q=https%3A%2F%2Fexternal.invalid",
  ])("preserves a valid app destination %s", (value) => {
    expect(safeAppRedirect(value)).toBe(value);
  });

  it("checks the normalized path before accepting navigation", () => {
    expect(safeAppRedirect("/app/settings/../licenses?q=demo")).toBe("/app/licenses?q=demo");
  });
});
