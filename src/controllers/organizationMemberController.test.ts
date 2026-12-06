import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request, Response } from "express";

/**
 * addMember is the sharpest of the holes measured on 2026-11-02: it returned
 * 201 for an org_admin acting on an org it had no claim to, and then called
 * keycloakAdminClient.setUserOrgAttribute, which rewrites the target user's
 * org_id and relocates them on their next login. That makes it a cross-tenant
 * takeover primitive rather than an information leak, so "Keycloak was not
 * touched" gets its own assertions below.
 */
const orgFindUnique = vi.fn();
const memberFindMany = vi.fn().mockResolvedValue([]);
const memberFindFirst = vi.fn().mockResolvedValue({ id: "m1" });
const memberCreate = vi.fn().mockResolvedValue({ id: "m1", role: "member" });
const memberUpdate = vi.fn().mockResolvedValue({ id: "m1", role: "admin" });
const memberDelete = vi.fn().mockResolvedValue({ id: "m1" });
const setUserOrgAttribute = vi.fn().mockResolvedValue(undefined);

const caller = vi.hoisted(() => ({
  ctx: {} as Record<string, unknown> | null,
}));

vi.mock("../lib/prisma", () => ({
  prisma: {
    organization: { findUnique: orgFindUnique },
    organizationMember: {
      findMany: memberFindMany,
      findFirst: memberFindFirst,
      create: memberCreate,
      update: memberUpdate,
      delete: memberDelete,
    },
  },
}));
vi.mock("../services/keycloakAdminClient", () => ({
  keycloakAdminClient: { setUserOrgAttribute },
}));
vi.mock("../lib/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/auth")>();
  return {
    ...actual,
    getUserContextFromRequest: () => caller.ctx,
  };
});

const { listMembers, addMember, updateMember, removeMember } =
  await import("./organizationMemberController");

const BOUC = "a0000000-0000-4000-8000-000000000001";
const PUBLIC = "a0000000-0000-4000-8000-000000000002";
const VICTIM = "d00b3047-a15d-46c2-9801-3fc4b537f75e";

const asOrgAdmin = () => {
  caller.ctx = {
    userId: "phase1-orgadmin",
    orgId: PUBLIC,
    activeOrgId: PUBLIC,
    roles: ["org_admin"],
    accessToken: "tok",
  };
};
const asBoucStaff = () => {
  caller.ctx = {
    userId: "piuser-1",
    orgId: BOUC,
    activeOrgId: null,
    roles: ["bouc_admin"],
    accessToken: "tok",
  };
};

function fakeRes() {
  const res = {
    json: vi.fn(() => res),
    status: vi.fn(() => res),
    send: vi.fn(() => res),
  } as unknown as Response;
  return res;
}

const req = (over: Record<string, unknown> = {}) =>
  ({ params: {}, body: {}, headers: {}, ...over }) as unknown as Request;

describe("organization member scoping", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    orgFindUnique.mockResolvedValue({ id: VICTIM });
    memberFindMany.mockResolvedValue([]);
    memberFindFirst.mockResolvedValue({ id: "m1" });
  });

  it("refuses listing another org's members, without a lookup", async () => {
    asOrgAdmin();
    const res = fakeRes();
    await listMembers(req({ params: { orgId: VICTIM } }), res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(orgFindUnique).not.toHaveBeenCalled();
  });

  it("refuses adding a member to another org, and never reaches Keycloak", async () => {
    asOrgAdmin();
    const res = fakeRes();
    await addMember(
      req({
        params: { orgId: VICTIM },
        body: { email: "someone", role: "owner" },
      }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(403);
    expect(memberCreate).not.toHaveBeenCalled();
    expect(setUserOrgAttribute).not.toHaveBeenCalled();
  });

  it("refuses pulling a user out of an org the caller cannot reach, before Keycloak", async () => {
    asOrgAdmin();
    // The target already belongs to VICTIM, which this caller cannot access.
    memberFindMany.mockResolvedValue([{ org_id: VICTIM }]);
    orgFindUnique.mockResolvedValue({ id: PUBLIC });
    const res = fakeRes();
    await addMember(
      req({
        params: { orgId: PUBLIC },
        body: { email: "victim-user", role: "member" },
      }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(403);
    expect(memberCreate).not.toHaveBeenCalled();
    expect(setUserOrgAttribute).not.toHaveBeenCalled();
  });

  it("lets an org admin add a user who belongs nowhere yet", async () => {
    asOrgAdmin();
    orgFindUnique.mockResolvedValue({ id: PUBLIC });
    const res = fakeRes();
    await addMember(
      req({
        params: { orgId: PUBLIC },
        body: { email: "newcomer", role: "member" },
      }),
      res,
    );

    expect(res.status).not.toHaveBeenCalledWith(403);
    expect(memberCreate).toHaveBeenCalled();
    expect(setUserOrgAttribute).toHaveBeenCalledWith("newcomer", PUBLIC);
  });

  it("lets bouc staff move a user between orgs", async () => {
    asBoucStaff();
    memberFindMany.mockResolvedValue([{ org_id: PUBLIC }]);
    orgFindUnique.mockResolvedValue({ id: VICTIM });
    const res = fakeRes();
    await addMember(
      req({
        params: { orgId: VICTIM },
        body: { email: "transferee", role: "member" },
      }),
      res,
    );

    expect(res.status).not.toHaveBeenCalledWith(403);
    expect(setUserOrgAttribute).toHaveBeenCalledWith("transferee", VICTIM);
  });

  it("refuses updating a member of another org, without a lookup", async () => {
    asOrgAdmin();
    const res = fakeRes();
    await updateMember(
      req({ params: { orgId: VICTIM, id: "m1" }, body: { role: "admin" } }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(403);
    expect(memberFindFirst).not.toHaveBeenCalled();
    expect(memberUpdate).not.toHaveBeenCalled();
  });

  it("refuses removing a member of another org, without a lookup", async () => {
    asOrgAdmin();
    const res = fakeRes();
    await removeMember(req({ params: { orgId: VICTIM, id: "m1" } }), res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(memberFindFirst).not.toHaveBeenCalled();
    expect(memberDelete).not.toHaveBeenCalled();
  });
});
