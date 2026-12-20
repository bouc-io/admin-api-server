import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request, Response } from "express";
import { fakeRes } from "../test/helpers";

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
  getOrganizationConfig,
  getOrganizationBySlug,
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

describe("organization handlers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    findUnique.mockResolvedValue({ id: VICTIM, tier: "personal" });
  });

  const statusOf = (res: Response) =>
    (res.status as unknown as { mock: { calls: unknown[][] } }).mock
      .calls[0]?.[0];
  const bodyOf = (res: Response) =>
    (res.json as unknown as { mock: { calls: unknown[][] } }).mock
      .calls[0]?.[0] as Record<string, unknown>;

  it.each([
    ["listOrganizations", listOrganizations],
    ["createOrganization", createOrganization],
    ["updateOrganization", updateOrganization],
    ["deleteOrganization", deleteOrganization],
  ])("%s answers 401 without a token", async (_n, handler) => {
    caller.ctx = null;
    const res = fakeRes();
    await handler(req({ params: { id: PUBLIC } }), res);
    expect(statusOf(res)).toBe(401);
  });

  it("adds tier limits to listed orgs, zero for an unknown tier", async () => {
    asBoucStaff();
    findMany.mockResolvedValueOnce([
      { id: "a", tier: "company" },
      { id: "b", tier: "legacy" },
    ]);
    const res = fakeRes();
    await listOrganizations(req(), res);
    expect(bodyOf(res).organizations).toEqual([
      { id: "a", tier: "company", max_seats: 25, monthly_spend: 149 },
      { id: "b", tier: "legacy", max_seats: 0, monthly_spend: 0 },
    ]);
  });

  it("returns an org with its tier limits, or 404", async () => {
    asBoucStaff();
    findUnique.mockResolvedValueOnce({ id: VICTIM, tier: "enterprise" });
    const res = fakeRes();
    await getOrganization(req({ params: { id: VICTIM } }), res);
    expect(bodyOf(res)).toMatchObject({ max_seats: 100, monthly_spend: 499 });

    findUnique.mockResolvedValueOnce(null);
    const missing = fakeRes();
    await getOrganization(req({ params: { id: VICTIM } }), missing);
    expect(statusOf(missing)).toBe(404);

    findUnique.mockResolvedValueOnce({ id: VICTIM, tier: "unknown" });
    const unknown = fakeRes();
    await getOrganization(req({ params: { id: VICTIM } }), unknown);
    expect(bodyOf(unknown)).toMatchObject({ max_seats: 0 });
  });

  it.each([
    [{ slug: "x", tier: "free" }, /required/],
    [{ name: "x", slug: "x", tier: "platinum" }, /tier must be one of/],
    [{ name: "x", slug: "x", tier: "free", status: "gone" }, /status must be/],
  ])("validates a create (%o)", async (body, message) => {
    asBoucStaff();
    const res = fakeRes();
    await createOrganization(req({ body }), res);
    expect(statusOf(res)).toBe(400);
    expect((bodyOf(res).error as { message: string }).message).toMatch(message);
    expect(create).not.toHaveBeenCalled();
  });

  it("creates an org with optional status and sso_config", async () => {
    asBoucStaff();
    create.mockResolvedValueOnce({ id: "new", status: "trial" });
    const res = fakeRes();
    await createOrganization(
      req({
        body: {
          name: "Acme",
          slug: "acme",
          tier: "company",
          status: "trial",
          sso_config: {},
        },
      }),
      res,
    );
    expect(create).toHaveBeenCalledWith({
      data: {
        name: "Acme",
        slug: "acme",
        tier: "company",
        status: "trial",
        sso_config: {},
      },
    });
    expect(statusOf(res)).toBe(201);
  });

  it.each([
    [{ code: "P2002" }, 409],
    [new Error("db"), 500],
  ])("maps a create failure %o", async (err, status) => {
    asBoucStaff();
    create.mockRejectedValueOnce(err);
    const res = fakeRes();
    await createOrganization(
      req({ body: { name: "A", slug: "a", tier: "free" } }),
      res,
    );
    expect(statusOf(res)).toBe(status);
  });

  it.each([
    [{ tier: "platinum" }, /tier must be one of/],
    [{ status: "gone" }, /status must be/],
  ])("validates an update (%o)", async (body, message) => {
    asBoucStaff();
    const res = fakeRes();
    await updateOrganization(req({ params: { id: VICTIM }, body }), res);
    expect(statusOf(res)).toBe(400);
    expect((bodyOf(res).error as { message: string }).message).toMatch(message);
  });

  it("answers 404 updating an unknown org", async () => {
    asBoucStaff();
    findUnique.mockResolvedValueOnce(null);
    const res = fakeRes();
    await updateOrganization(
      req({ params: { id: VICTIM }, body: { name: "x" } }),
      res,
    );
    expect(statusOf(res)).toBe(404);
    expect(update).not.toHaveBeenCalled();
  });

  it("writes every given field on an update", async () => {
    asBoucStaff();
    findUnique.mockResolvedValueOnce({
      id: VICTIM,
      tier: "company",
      status: "active",
    });
    const res = fakeRes();
    await updateOrganization(
      req({
        params: { id: VICTIM },
        body: {
          name: "n",
          slug: "s",
          tier: "company",
          status: "active",
          sso_config: {},
        },
      }),
      res,
    );
    expect(update).toHaveBeenCalledWith({
      where: { id: VICTIM },
      data: {
        name: "n",
        slug: "s",
        tier: "company",
        status: "active",
        sso_config: {},
      },
    });
  });

  it.each([
    [{ code: "P2002" }, 409],
    [new Error("db"), 500],
  ])("maps an update failure %o", async (err, status) => {
    asBoucStaff();
    update.mockRejectedValueOnce(err);
    const res = fakeRes();
    await updateOrganization(
      req({ params: { id: VICTIM }, body: { slug: "taken" } }),
      res,
    );
    expect(statusOf(res)).toBe(status);
  });

  it("refuses staff pinned to another org deleting this one", async () => {
    asBoucStaff();
    caller.ctx = { ...caller.ctx, activeOrgId: BOUC };
    const res = fakeRes();
    await deleteOrganization(req({ params: { id: VICTIM } }), res);
    expectForbidden(res);
  });

  it("answers 404 deleting an unknown org, and 500 on a database error", async () => {
    asBoucStaff();
    findUnique.mockResolvedValueOnce(null);
    const missing = fakeRes();
    await deleteOrganization(req({ params: { id: VICTIM } }), missing);
    expect(statusOf(missing)).toBe(404);

    destroy.mockRejectedValueOnce(new Error("db"));
    const failed = fakeRes();
    await deleteOrganization(req({ params: { id: VICTIM } }), failed);
    expect(statusOf(failed)).toBe(500);
  });

  it.each([
    ["listOrganizations", listOrganizations, findMany],
    ["getOrganization", getOrganization, findUnique],
  ])("%s answers 500 on a database error", async (_n, handler, fn) => {
    asBoucStaff();
    fn.mockRejectedValueOnce(new Error("db"));
    const res = fakeRes();
    await handler(req({ params: { id: VICTIM } }), res);
    expect(statusOf(res)).toBe(500);
  });
});

describe.each([
  ["getOrganizationConfig", getOrganizationConfig, { id: PUBLIC }],
  ["getOrganizationBySlug", getOrganizationBySlug, { slug: "public" }],
])("%s", (_name, handler, params) => {
  const PUBLIC_ORG = {
    id: PUBLIC,
    name: "Public",
    slug: "public",
    tier: "free",
  };
  const OTHER_ORG = { id: VICTIM, name: "V", slug: "victim", tier: "company" };
  const statusOf = (res: Response) =>
    (res.status as unknown as { mock: { calls: unknown[][] } }).mock
      .calls[0]?.[0];

  beforeEach(() => vi.clearAllMocks());

  it.each([
    ["bouc staff on any org", ["bouc_admin"], OTHER_ORG, undefined],
    ["a public user on the public org", ["public_user"], PUBLIC_ORG, undefined],
    ["a public user on another org", ["public_user"], OTHER_ORG, 403],
    ["an org user on their own org", ["org_user"], PUBLIC_ORG, undefined],
    ["an org user on another org", ["org_user"], OTHER_ORG, 403],
  ])("scopes %s", async (_c, roles, org, status) => {
    caller.ctx = { orgId: PUBLIC, activeOrgId: PUBLIC, roles };
    findUnique.mockResolvedValueOnce(org);
    const res = fakeRes();
    await handler(req({ params }), res);
    expect(statusOf(res)).toBe(status);
    if (!status) expect(res.json).toHaveBeenCalledWith(org);
  });

  it("answers an unauthenticated caller without a scope check", async () => {
    caller.ctx = null;
    findUnique.mockResolvedValueOnce(OTHER_ORG);
    const res = fakeRes();
    await handler(req({ params }), res);
    expect(res.json).toHaveBeenCalledWith(OTHER_ORG);
  });

  it("answers 404 and 500", async () => {
    caller.ctx = null;
    findUnique.mockResolvedValueOnce(null);
    const missing = fakeRes();
    await handler(req({ params }), missing);
    expect(statusOf(missing)).toBe(404);

    findUnique.mockRejectedValueOnce(new Error("db"));
    const failed = fakeRes();
    await handler(req({ params }), failed);
    expect(statusOf(failed)).toBe(500);
  });
});
