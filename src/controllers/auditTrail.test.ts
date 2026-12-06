import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request, Response } from "express";

/**
 * Regression guard for Phase 12, decision E: the actions that move identity or
 * configuration across organizations each write an audit record, refusals
 * included, and no record ever carries a secret value. Measured before (B5): no
 * `"audit":true` line in any service, and the Keycloak org_id move recorded
 * nowhere.
 */

const audit = vi.hoisted(() => vi.fn());
const prismaMock = vi.hoisted(() => ({
  organization: { findUnique: vi.fn(), update: vi.fn() },
  organizationMember: { findMany: vi.fn(), create: vi.fn() },
  llmProvider: { findUnique: vi.fn(), update: vi.fn() },
}));
const setUserOrgAttribute = vi.hoisted(() => vi.fn());
const caller = vi.hoisted(() => ({
  ctx: null as Record<string, unknown> | null,
}));

vi.mock("../lib/audit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/audit")>()),
  audit,
}));
vi.mock("../lib/prisma", () => ({ prisma: prismaMock }));
vi.mock("../services/keycloakAdminClient", () => ({
  keycloakAdminClient: { setUserOrgAttribute },
}));
vi.mock("../services/encryptionService", () => ({
  encrypt: (v: string) => `enc(${v.length})`,
  decrypt: (v: string) => v,
}));
vi.mock("../lib/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/auth")>()),
  getUserContextFromRequest: () => caller.ctx,
}));

const { updateOrganization } = await import("./organizationController");
const { addMember } = await import("./organizationMemberController");
const { updateProvider } = await import("./llmProvidersController");

const BOUC = "a0000000-0000-4000-8000-000000000001";
const PUBLIC = "a0000000-0000-4000-8000-000000000002";
const VICTIM = "d00b3047-a15d-46c2-9801-3fc4b537f75e";

const orgAdmin = {
  userId: "phase1-orgadmin",
  orgId: PUBLIC,
  activeOrgId: PUBLIC,
  roles: ["org_admin"],
  accessToken: "eyJ.org-admin.token",
  sub: "sub-oa",
  sid: "sid-oa",
  azp: "oauth2-proxy",
};
const staff = {
  userId: "piuser-1",
  orgId: BOUC,
  activeOrgId: null,
  roles: ["bouc_admin"],
  accessToken: "eyJ.staff.token",
  sub: "sub-st",
  sid: "sid-st",
  azp: "oauth2-proxy",
};

function fakeRes() {
  const res = {
    json: vi.fn(() => res),
    status: vi.fn(() => res),
    send: vi.fn(() => res),
  } as unknown as Response;
  return res;
}
const req = (over: Record<string, unknown>) =>
  ({
    params: {},
    body: {},
    headers: {},
    query: {},
    ...over,
  }) as unknown as Request;

const events = () => audit.mock.calls.map((c) => c[1]);

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.organizationMember.findMany.mockResolvedValue([]);
});

describe("organizations", () => {
  it("a refused update of another org writes a denied record, with the actor", async () => {
    caller.ctx = orgAdmin;
    await updateOrganization(
      req({ params: { id: VICTIM }, body: { name: "pwned" } }),
      fakeRes(),
    );

    expect(audit).toHaveBeenCalledOnce();
    const [actor, event] = audit.mock.calls[0];
    expect(actor).toMatchObject({ userId: "phase1-orgadmin", sub: "sub-oa" });
    expect(event).toMatchObject({
      action: "organization.update",
      outcome: "denied",
      subject: { type: "organization", id: VICTIM },
      orgId: VICTIM,
    });
  });

  it("a refused tier change on its own org names the fields", async () => {
    caller.ctx = orgAdmin;
    await updateOrganization(
      req({ params: { id: PUBLIC }, body: { tier: "enterprise" } }),
      fakeRes(),
    );

    expect(events()[0]).toMatchObject({
      action: "organization.update",
      outcome: "denied",
      details: { fields: ["tier"] },
    });
  });

  it("a staff tier change records the old and new value", async () => {
    caller.ctx = staff;
    prismaMock.organization.findUnique.mockResolvedValue({
      id: PUBLIC,
      tier: "free",
      status: "active",
    });
    prismaMock.organization.update.mockResolvedValue({ id: PUBLIC });

    await updateOrganization(
      req({ params: { id: PUBLIC }, body: { tier: "company" } }),
      fakeRes(),
    );

    expect(events()[0]).toMatchObject({
      action: "organization.update",
      outcome: "success",
      details: { changed: ["tier"], tier: { from: "free", to: "company" } },
    });
  });
});

describe("members and the Keycloak org_id move", () => {
  beforeEach(() => {
    caller.ctx = staff;
    prismaMock.organization.findUnique.mockResolvedValue({ id: VICTIM });
    prismaMock.organizationMember.create.mockResolvedValue({
      id: "m1",
      role: "member",
    });
  });

  it("an add writes the member record AND the org_id move with previous and new org", async () => {
    setUserOrgAttribute.mockResolvedValue({
      updated: true,
      previousOrgId: PUBLIC,
    });

    await addMember(
      req({ params: { orgId: VICTIM }, body: { user_id: "someone" } }),
      fakeRes(),
    );

    expect(events().map((e) => e.action)).toEqual([
      "organization.member.add",
      "keycloak.user.org_id",
    ]);
    expect(events()[1]).toMatchObject({
      outcome: "success",
      subject: { type: "user", id: "someone" },
      details: { previous_org_id: PUBLIC, new_org_id: VICTIM },
    });
  });

  it("a user missing from the realm is recorded as a failed move", async () => {
    setUserOrgAttribute.mockResolvedValue({
      updated: false,
      previousOrgId: null,
    });

    await addMember(
      req({ params: { orgId: VICTIM }, body: { user_id: "ghost" } }),
      fakeRes(),
    );

    expect(events()[1]).toMatchObject({
      action: "keycloak.user.org_id",
      outcome: "failed",
    });
  });

  it("a Keycloak error is recorded as a failed move", async () => {
    setUserOrgAttribute.mockRejectedValue(new Error("kc down"));

    await addMember(
      req({ params: { orgId: VICTIM }, body: { user_id: "someone" } }),
      fakeRes(),
    );

    expect(events()[1]).toMatchObject({
      action: "keycloak.user.org_id",
      outcome: "failed",
    });
  });

  it("a refused cross-org move is recorded, and Keycloak is untouched", async () => {
    caller.ctx = orgAdmin;
    prismaMock.organization.findUnique.mockResolvedValue({ id: PUBLIC });
    prismaMock.organizationMember.findMany.mockResolvedValue([
      { org_id: BOUC },
    ]);

    await addMember(
      req({ params: { orgId: PUBLIC }, body: { user_id: "piuser-1" } }),
      fakeRes(),
    );

    expect(setUserOrgAttribute).not.toHaveBeenCalled();
    expect(events()[0]).toMatchObject({
      action: "organization.member.add",
      outcome: "denied",
      subject: { type: "user", id: "piuser-1" },
    });
  });
});

describe("secrets never reach the record", () => {
  it("a provider key change is named, not valued", async () => {
    caller.ctx = staff;
    prismaMock.llmProvider.findUnique.mockResolvedValue({
      id: "p1",
      org_id: null,
      api_endpoint: "http://ollama-chart.default.svc.cluster.local",
    });
    prismaMock.llmProvider.update.mockResolvedValue({
      id: "p1",
      name: "Ollama",
      api_key_enc: "enc",
    });

    await updateProvider(
      req({
        params: { id: "p1" },
        body: {
          api_key: "sk-live-supersecret",
          api_endpoint: "https://x.example",
        },
      }),
      fakeRes(),
    );

    const event = events()[0];
    expect(event.details.changed).toEqual(
      expect.arrayContaining(["api_key", "api_endpoint"]),
    );
    expect(JSON.stringify(audit.mock.calls)).not.toContain("supersecret");
    expect(JSON.stringify(audit.mock.calls[0][1])).not.toContain("eyJ");
  });
});
