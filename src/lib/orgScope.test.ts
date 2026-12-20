import { describe, it, expect } from "vitest";
import {
  canAccessOrg,
  canManageOrgLifecycle,
  orgListFilter,
  canAdoptMemberFromOrg,
  type OrgScopeContext,
} from "./orgScope";

/**
 * Measured 2026-11-02 before this module existed: an org_admin whose org was
 * `public` could list every org in the cluster, and read, rename, add members
 * to and delete an org it had no claim to. Every case below is one of those.
 */
const BOUC = "a0000000-0000-4000-8000-000000000001";
const PUBLIC = "a0000000-0000-4000-8000-000000000002";
const OTHER = "d00b3047-a15d-46c2-9801-3fc4b537f75e";

const ctx = (over: Partial<OrgScopeContext> = {}): OrgScopeContext => ({
  roles: ["org_admin"],
  orgId: PUBLIC,
  activeOrgId: PUBLIC,
  ...over,
});

const staffGlobal = ctx({
  roles: ["bouc_admin"],
  orgId: BOUC,
  activeOrgId: null,
});
const staffPinned = ctx({
  roles: ["bouc_admin"],
  orgId: BOUC,
  activeOrgId: OTHER,
});
const orgAdmin = ctx();

describe("canAccessOrg", () => {
  it("lets global bouc staff reach any org", () => {
    expect(canAccessOrg(staffGlobal, OTHER)).toBe(true);
    expect(canAccessOrg(staffGlobal, PUBLIC)).toBe(true);
    expect(canAccessOrg(staffGlobal, BOUC)).toBe(true);
  });

  it("pins bouc staff to the org they selected", () => {
    expect(canAccessOrg(staffPinned, OTHER)).toBe(true);
    expect(canAccessOrg(staffPinned, PUBLIC)).toBe(false);
  });

  it("pins an org admin to its own org", () => {
    expect(canAccessOrg(orgAdmin, PUBLIC)).toBe(true);
    expect(canAccessOrg(orgAdmin, OTHER)).toBe(false);
    expect(canAccessOrg(orgAdmin, BOUC)).toBe(false);
  });

  it("refuses a caller whose token carries no org", () => {
    expect(canAccessOrg(ctx({ orgId: null, activeOrgId: null }), PUBLIC)).toBe(
      false,
    );
  });

  it("ignores X-Active-Org for non-staff, so it cannot be used to escape", () => {
    // activeOrgId is already resolved to orgId for non-staff in lib/auth, but
    // assert the helper does not honour a mismatched value either way.
    expect(canAccessOrg(ctx({ activeOrgId: OTHER }), OTHER)).toBe(false);
  });

  it("refuses public_user outright on another org", () => {
    expect(
      canAccessOrg(ctx({ roles: ["public_user"], orgId: PUBLIC }), OTHER),
    ).toBe(false);
  });
});

describe("canManageOrgLifecycle", () => {
  it("allows bouc staff to create and delete orgs", () => {
    expect(canManageOrgLifecycle(staffGlobal)).toBe(true);
    expect(canManageOrgLifecycle(staffPinned)).toBe(true);
  });

  it("refuses org admins, including enterprise", () => {
    expect(canManageOrgLifecycle(orgAdmin)).toBe(false);
    expect(
      canManageOrgLifecycle(ctx({ roles: ["org_admin_enterprise"] })),
    ).toBe(false);
  });
});

describe("orgListFilter", () => {
  it("does not filter for global staff", () => {
    expect(orgListFilter(staffGlobal)).toEqual({});
  });

  it("narrows staff to their selected org", () => {
    expect(orgListFilter(staffPinned)).toEqual({ id: OTHER });
  });

  it("narrows an org admin to its own org", () => {
    expect(orgListFilter(orgAdmin)).toEqual({ id: PUBLIC });
  });

  it("gives staff pinned to an org the full directory on scope=all", () => {
    expect(orgListFilter(staffPinned, "all")).toEqual({});
  });

  it("gives staff whose active org is their JWT org the full directory", () => {
    const staffOnJwtOrg = ctx({
      roles: ["bouc_admin"],
      orgId: BOUC,
      activeOrgId: BOUC,
    });
    expect(orgListFilter(staffOnJwtOrg)).toEqual({ id: BOUC });
    expect(orgListFilter(staffOnJwtOrg, "all")).toEqual({});
  });

  it("does not let an org admin widen its view with scope=all", () => {
    expect(orgListFilter(orgAdmin, "all")).toEqual({ id: PUBLIC });
  });

  it("ignores any other scope value", () => {
    expect(orgListFilter(staffPinned, "ALL")).toEqual({ id: OTHER });
    expect(orgListFilter(staffPinned, ["all"])).toEqual({ id: OTHER });
  });

  it("matches nothing for a caller with no org", () => {
    expect(orgListFilter(ctx({ orgId: null, activeOrgId: null }))).toEqual({
      id: null,
    });
  });
});

describe("canAdoptMemberFromOrg", () => {
  it("lets an org admin add a user who belongs nowhere", () => {
    expect(canAdoptMemberFromOrg(orgAdmin, [])).toBe(true);
  });

  it("lets an org admin re-add a user already in its own org", () => {
    expect(canAdoptMemberFromOrg(orgAdmin, [PUBLIC])).toBe(true);
  });

  it("refuses an org admin pulling a user out of another org", () => {
    expect(canAdoptMemberFromOrg(orgAdmin, [OTHER])).toBe(false);
    expect(canAdoptMemberFromOrg(orgAdmin, [PUBLIC, OTHER])).toBe(false);
  });

  it("lets bouc staff move a user between orgs", () => {
    expect(canAdoptMemberFromOrg(staffGlobal, [OTHER])).toBe(true);
  });
});
