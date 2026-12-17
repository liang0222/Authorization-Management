import { describe, expect, it } from "vitest";
import { resolveLoginMembership } from "@/lib/auth/organization-selection";

const membership = (organizationId: string, status = "active") => ({
  organization_id: organizationId,
  organizations: { status },
});

describe("登录组织选择", () => {
  it("没有活动成员关系时拒绝建立会话", () => {
    expect(resolveLoginMembership([])).toEqual({ kind: "none" });
  });

  it("只有已停用组织时不返回组织选择", () => {
    expect(resolveLoginMembership([membership("disabled-org", "disabled")])).toEqual({ kind: "inactive" });
  });

  it("多个可用组织要求用户明确选择，并过滤已停用组织", () => {
    const memberships = [membership("first-org"), membership("disabled-org", "disabled"), membership("second-org")];

    expect(resolveLoginMembership(memberships)).toEqual({
      kind: "select",
      memberships: [memberships[0], memberships[2]],
    });
  });

  it("单组织账号沿用一次提交完成登录", () => {
    const only = membership("only-org");
    expect(resolveLoginMembership([only])).toEqual({ kind: "selected", membership: only });
  });

  it("只接受当前用户实际加入且仍启用的所选组织", () => {
    const memberships = [membership("first-org"), membership("disabled-org", "disabled")];

    expect(resolveLoginMembership(memberships, "first-org")).toEqual({
      kind: "selected",
      membership: memberships[0],
    });
    expect(resolveLoginMembership(memberships, "foreign-org")).toEqual({ kind: "unauthorized" });
    expect(resolveLoginMembership(memberships, "disabled-org")).toEqual({ kind: "unauthorized" });
  });
});
