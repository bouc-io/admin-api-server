import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request, Response } from "express";

/**
 * Regression guard for the org scoping measured open on 2026-11-02: an
 * org_admin of `public` got 200 on read, 200 on rename, 201 on add-member and
 * 204 on delete against an org it had no claim to.
 *
 * The assertion that matters in each denial case is not only the 403 but that
 * prisma was never touched. The scope check has to run BEFORE the lookup, or a
 * 404-for-unknown / 403-for-known split turns these routes into an existence
 * oracle for other tenants' org ids.
 */
const findMany = vi.fn().mockResolvedValue([]);
const findUnique = vi.fn().mockResolvedValue(null);
const create = vi.fn().mockResolvedValue({ id: "new" });
const update = vi.fn().mockResolvedValue({ id: "x" });
const destroy = vi.fn().mockResolvedValue({ id: "x" });

const caller = vi.hoisted(() => ({
  ctx: {} as Record<string, unknown> | null,
}));

vi.mock("../lib/prisma", () => ({
  prisma: {
    organization: { findMany, findUnique, create, update, delete: destroy },
  },
}));
vi.mock("../lib/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/auth")>();
  return {
    ...actual,
    getUserContextFromRequest: () => caller.ctx,
  };
});

const {
  listOrganizations,
  getOrganization,
  createOrganization,
  updateOrganization,
  deleteOrganization,
} = await import("./organizationController");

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

const expectForbidden = (res: Response) => {
  expect(res.status).toHaveBeenCalledWith(403);
  expect(findUnique).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
  expect(destroy).not.toHaveBeenCalled();
};

describe("organization scoping", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    findUnique.mockResolvedValue({ id: VICTIM, tier: "personal" });
  });

  it("lists only the caller's own org for an org admin", async () => {
    asOrgAdmin();
    await listOrganizations(req(), fakeRes());

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: PUBLIC } }),
    );
  });

  it("lists every org for global bouc staff", async () => {
    asBoucStaff();
    await listOrganizations(req(), fakeRes());

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: {} }),
    );
  });

  it("lists every org for pinned bouc staff on scope=all", async () => {
    asBoucStaff();
    caller.ctx = { ...caller.ctx, activeOrgId: BOUC };
    await listOrganizations(req({ query: { scope: "all" } }), fakeRes());

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: {} }),
    );
  });

  it("does not let an org admin widen the list with scope=all", async () => {
    asOrgAdmin();
    await listOrganizations(req({ query: { scope: "all" } }), fakeRes());

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: PUBLIC } }),
    );
  });

  it("refuses reading another org, without a lookup", async () => {
    asOrgAdmin();
    const res = fakeRes();
    await getOrganization(req({ params: { id: VICTIM } }), res);

    expectForbidden(res);
  });

  it("allows reading its own org", async () => {
    asOrgAdmin();
    findUnique.mockResolvedValue({ id: PUBLIC, tier: "free", members: [] });
    const res = fakeRes();
    await getOrganization(req({ params: { id: PUBLIC } }), res);

    expect(res.status).not.toHaveBeenCalledWith(403);
    expect(findUnique).toHaveBeenCalled();
  });

  it("refuses renaming another org, without a lookup", async () => {
    asOrgAdmin();
    const res = fakeRes();
    await updateOrganization(
      req({ params: { id: VICTIM }, body: { name: "pwned" } }),
      res,
    );

    expectForbidden(res);
  });

  it("refuses creating an org for an org admin", async () => {
    asOrgAdmin();
    const res = fakeRes();
    await createOrganization(
      req({ body: { name: "x", slug: "x", tier: "personal" } }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(403);
    expect(create).not.toHaveBeenCalled();
  });

  it("refuses deleting another org, without a lookup", async () => {
    asOrgAdmin();
    const res = fakeRes();
    await deleteOrganization(req({ params: { id: VICTIM } }), res);

    expectForbidden(res);
  });

  it("refuses deleting even its own org, since lifecycle is staff-only", async () => {
    asOrgAdmin();
    const res = fakeRes();
    await deleteOrganization(req({ params: { id: PUBLIC } }), res);

    expectForbidden(res);
  });

  it("still lets bouc staff delete any org", async () => {
    asBoucStaff();
    const res = fakeRes();
    await deleteOrganization(req({ params: { id: VICTIM } }), res);

    expect(res.status).not.toHaveBeenCalledWith(403);
    expect(destroy).toHaveBeenCalledWith({ where: { id: VICTIM } });
  });

  // Phase 9, step 9.5: tier and status are billing and lifecycle. An org admin
  // could set its own org to `enterprise` or lift its own suspension.
  it.each([
    ["tier", { tier: "enterprise" }],
    ["status", { status: "active" }],
  ])(
    "refuses an org admin changing its own org's %s, without a lookup",
    async (_field, body) => {
      asOrgAdmin();
      const res = fakeRes();
      await updateOrganization(req({ params: { id: PUBLIC }, body }), res);

      expectForbidden(res);
    },
  );

  it("still lets an org admin rename its own org", async () => {
    asOrgAdmin();
    findUnique.mockResolvedValue({ id: PUBLIC, tier: "personal" });
    const res = fakeRes();
    await updateOrganization(
      req({ params: { id: PUBLIC }, body: { name: "renamed" } }),
      res,
    );

    expect(res.status).not.toHaveBeenCalledWith(403);
    expect(update).toHaveBeenCalledOnce();
  });

  it("lets bouc staff change tier and status", async () => {
    asBoucStaff();
    const res = fakeRes();
    await updateOrganization(
      req({
        params: { id: VICTIM },
        body: { tier: "enterprise", status: "suspended" },
      }),
      res,
    );

    expect(res.status).not.toHaveBeenCalledWith(403);
    expect(update).toHaveBeenCalledOnce();
  });

  it("refuses an unauthenticated caller before any scope decision", async () => {
    caller.ctx = null;
    const res = fakeRes();
    await getOrganization(req({ params: { id: PUBLIC } }), res);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(findUnique).not.toHaveBeenCalled();
  });
});
