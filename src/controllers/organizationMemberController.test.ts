import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request } from "express";
import { fakeRes } from "../test/helpers";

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

describe("organization member handlers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    asOrgAdmin();
    orgFindUnique.mockResolvedValue({ id: PUBLIC });
    memberFindMany.mockResolvedValue([]);
    memberFindFirst.mockResolvedValue({
      id: "m1",
      user_id: "u1",
      role: "member",
    });
    setUserOrgAttribute.mockResolvedValue({
      updated: true,
      previousOrgId: null,
    });
  });

  const statusOf = (res: ReturnType<typeof fakeRes>) =>
    (res.status as unknown as { mock: { calls: unknown[][] } }).mock
      .calls[0]?.[0];
  const own = (over: Record<string, unknown> = {}) =>
    req({ params: { orgId: PUBLIC, id: "m1" }, ...over });

  it.each([
    ["listMembers", listMembers],
    ["addMember", addMember],
    ["updateMember", updateMember],
    ["removeMember", removeMember],
  ])("%s answers 401 without a token", async (_n, handler) => {
    caller.ctx = null;
    const res = fakeRes();
    await handler(own(), res);
    expect(statusOf(res)).toBe(401);
  });

  it("lists an org's members newest first, or 404s an unknown org", async () => {
    memberFindMany.mockResolvedValueOnce([{ id: "m1" }]);
    const res = fakeRes();
    await listMembers(own(), res);
    expect(memberFindMany).toHaveBeenCalledWith({
      where: { org_id: PUBLIC },
      orderBy: { joined_at: "desc" },
    });
    expect(res.json).toHaveBeenCalledWith({ members: [{ id: "m1" }] });

    orgFindUnique.mockResolvedValueOnce(null);
    const missing = fakeRes();
    await listMembers(own(), missing);
    expect(statusOf(missing)).toBe(404);
  });

  it.each([
    [{}, /user_id or email is required/],
    [{ user_id: "u1", role: "god" }, /role must be one of/],
  ])("validates an add (%o)", async (body, message) => {
    const res = fakeRes();
    await addMember(own({ body }), res);
    expect(statusOf(res)).toBe(400);
    expect(
      (res.json as unknown as { mock: { calls: unknown[][] } }).mock
        .calls[0][0],
    ).toMatchObject({ error: { message: expect.stringMatching(message) } });
  });

  it("404s adding to an unknown org", async () => {
    orgFindUnique.mockResolvedValueOnce(null);
    const res = fakeRes();
    await addMember(own({ body: { user_id: "u1" } }), res);
    expect(statusOf(res)).toBe(404);
    expect(memberCreate).not.toHaveBeenCalled();
  });

  it("adds by user_id with the default role, ignoring the user's own org", async () => {
    memberFindMany.mockResolvedValueOnce([{ org_id: PUBLIC }]);
    const res = fakeRes();
    await addMember(own({ body: { user_id: "u1" } }), res);
    expect(memberCreate).toHaveBeenCalledWith({
      data: { org_id: PUBLIC, user_id: "u1", role: "member" },
    });
    expect(statusOf(res)).toBe(201);
  });

  it.each([
    [
      "the user is missing from the realm",
      { updated: false, previousOrgId: null },
    ],
    ["Keycloak is down", new Error("kc down")],
  ])("still answers 201 when %s", async (_c, outcome) => {
    if (outcome instanceof Error)
      setUserOrgAttribute.mockRejectedValueOnce(outcome);
    else setUserOrgAttribute.mockResolvedValueOnce(outcome);
    const res = fakeRes();
    await addMember(own({ body: { email: "u@x" } }), res);
    expect(statusOf(res)).toBe(201);
  });

  it.each([
    [{ code: "P2002" }, 409],
    [new Error("db"), 500],
  ])("maps an add failure %o", async (err, status) => {
    memberCreate.mockRejectedValueOnce(err);
    const res = fakeRes();
    await addMember(own({ body: { user_id: "u1" } }), res);
    expect(statusOf(res)).toBe(status);
  });

  it.each([[{}], [{ role: "god" }]])(
    "rejects an update without a valid role (%o)",
    async (body) => {
      const res = fakeRes();
      await updateMember(own({ body }), res);
      expect(statusOf(res)).toBe(400);
      expect(memberFindFirst).not.toHaveBeenCalled();
    },
  );

  it("updates a member's role within the org", async () => {
    memberUpdate.mockResolvedValueOnce({ id: "m1", role: "admin" });
    const res = fakeRes();
    await updateMember(own({ body: { role: "admin" } }), res);
    expect(memberFindFirst).toHaveBeenCalledWith({
      where: { id: "m1", org_id: PUBLIC },
    });
    expect(memberUpdate).toHaveBeenCalledWith({
      where: { id: "m1" },
      data: { role: "admin" },
    });
    expect(res.json).toHaveBeenCalledWith({ id: "m1", role: "admin" });
  });

  it("removes a member and answers 204", async () => {
    const res = fakeRes();
    await removeMember(own(), res);
    expect(memberDelete).toHaveBeenCalledWith({ where: { id: "m1" } });
    expect(statusOf(res)).toBe(204);
  });

  it.each([
    ["updateMember", updateMember, { role: "admin" }],
    ["removeMember", removeMember, {}],
  ])(
    "%s 404s a member of another org and 500s on a database error",
    async (_n, handler, body) => {
      memberFindFirst.mockResolvedValueOnce(null);
      const missing = fakeRes();
      await handler(own({ body }), missing);
      expect(statusOf(missing)).toBe(404);

      memberFindFirst.mockRejectedValueOnce(new Error("db"));
      const failed = fakeRes();
      await handler(own({ body }), failed);
      expect(statusOf(failed)).toBe(500);
    },
  );

  it("answers 500 when listing fails", async () => {
    orgFindUnique.mockRejectedValueOnce(new Error("db"));
    const res = fakeRes();
    await listMembers(own(), res);
    expect(statusOf(res)).toBe(500);
  });
});
