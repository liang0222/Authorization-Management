export interface LoginMembership {
  organization_id: string;
  organizations: { status: string };
}

export type LoginMembershipResolution<T extends LoginMembership> =
  | { kind: "none" }
  | { kind: "inactive" }
  | { kind: "unauthorized" }
  | { kind: "select"; memberships: T[] }
  | { kind: "selected"; membership: T };

/** Resolve a login tenant only from active memberships in active organizations. */
export function resolveLoginMembership<T extends LoginMembership>(
  memberships: readonly T[],
  organizationId?: string,
): LoginMembershipResolution<T> {
  if (memberships.length === 0) return { kind: "none" };

  const activeMemberships = memberships.filter((membership) => membership.organizations.status === "active");
  if (activeMemberships.length === 0) return { kind: "inactive" };

  if (organizationId) {
    const membership = activeMemberships.find((item) => item.organization_id === organizationId);
    return membership ? { kind: "selected", membership } : { kind: "unauthorized" };
  }

  if (activeMemberships.length > 1) return { kind: "select", memberships: activeMemberships };
  return { kind: "selected", membership: activeMemberships[0] };
}
