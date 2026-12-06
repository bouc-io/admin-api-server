import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request, Response } from "express";

/**
 * Regression guard for the two admin-api findings of the Phase 11/12 pass, fixed in
 * Phase 13 (step 13.3):
 *  - an instruction created for an org missing from the organizations table was
 *    silently created as PLATFORM-WIDE, served to every organization (same for a
 *    non-staff caller whose token carries no org);
 *  - an assignment could point at another org's LLM provider, spending that org's
 *    API key (and a non-staff caller with no org wrote the platform-wide row).
 */

const audit = vi.hoisted(() => vi.fn());
const prismaMock = vi.hoisted(() => ({
  organization: { findUnique: vi.fn() },
  llmInstruction: { create: vi.fn(), findMany: vi.fn() },
  llmProvider: { findUnique: vi.fn() },
  llmAssignment: { findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
}));
const caller = vi.hoisted(() => ({
  ctx: null as Record<string, unknown> | null,
}));

vi.mock("../lib/audit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/audit")>()),
  audit,
}));
vi.mock("../lib/prisma", () => ({ prisma: prismaMock }));
vi.mock("../services/encryptionService", () => ({
  encrypt: (v: string) => `enc(${v.length})`,
  decrypt: (v: string) => v,
}));
vi.mock("../lib/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/auth")>()),
  getUserContextFromRequest: () => caller.ctx,
}));

const { createInstruction, listInstructions } =
  await import("./instructionsController");
const { updateAssignment } = await import("./llmAssignmentsController");

const BOUC = "a0000000-0000-4000-8000-000000000001";
const PUBLIC = "a0000000-0000-4000-8000-000000000002";
const GHOST = "d00b3047-0000-4000-8000-00000000dead";

const base = {
  activeOrgId: null,
  accessToken: "eyJ.token",
  sub: "sub-x",
  sid: "sid-x",
  azp: "oauth2-proxy",
};
const orgAdmin = (orgId: string | null) => ({
  ...base,
  userId: "phase1-orgadmin",
  orgId,
  activeOrgId: orgId,
  roles: ["org_admin_enterprise"],
});
const staff = {
  ...base,
  userId: "piuser-1",
  orgId: BOUC,
  roles: ["bouc_admin"],
};

function fakeRes() {
  const res = {
    json: vi.fn(() => res),
    status: vi.fn(() => res),
    send: vi.fn(() => res),
  } as unknown as Response & {
    status: ReturnType<typeof vi.fn>;
    json: ReturnType<typeof vi.fn>;
  };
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

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.llmInstruction.create.mockResolvedValue({ id: "i1" });
  prismaMock.llmAssignment.findFirst.mockResolvedValue(null);
  prismaMock.llmAssignment.create.mockResolvedValue({ id: "a1" });
});

describe("createInstruction never falls back to platform-wide", () => {
  it("refuses an org missing from the organizations table with 400", async () => {
    caller.ctx = orgAdmin(GHOST);
    prismaMock.organization.findUnique.mockResolvedValue(null);
    const res = fakeRes();

    await createInstruction(req({ body: { title: "t", content: "c" } }), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(prismaMock.llmInstruction.create).not.toHaveBeenCalled();
    expect(audit.mock.calls[0][1]).toMatchObject({
      action: "instruction.create",
      outcome: "denied",
      reason: "unknown organization",
    });
  });

  it("refuses a non-staff caller whose token carries no org with 403", async () => {
    caller.ctx = orgAdmin(null);
    const res = fakeRes();

    await createInstruction(req({ body: { title: "t", content: "c" } }), res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(prismaMock.organization.findUnique).not.toHaveBeenCalled();
    expect(prismaMock.llmInstruction.create).not.toHaveBeenCalled();
  });

  it("still creates an org instruction for a known org", async () => {
    caller.ctx = orgAdmin(PUBLIC);
    prismaMock.organization.findUnique.mockResolvedValue({ id: PUBLIC });
    const res = fakeRes();

    await createInstruction(req({ body: { title: "t", content: "c" } }), res);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(
      prismaMock.llmInstruction.create.mock.calls[0][0].data,
    ).toMatchObject({ org_id: PUBLIC });
  });

  it("still lets staff create a platform-wide instruction", async () => {
    caller.ctx = staff;
    const res = fakeRes();

    await createInstruction(req({ body: { title: "t", content: "c" } }), res);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(
      prismaMock.llmInstruction.create.mock.calls[0][0].data,
    ).not.toHaveProperty("org_id");
  });
});

describe("listInstructions never gives a non-staff caller every org", () => {
  beforeEach(() => {
    prismaMock.llmInstruction.findMany.mockResolvedValue([]);
  });

  it("refuses a non-staff caller whose token carries no org with 403", async () => {
    caller.ctx = orgAdmin(null);
    const res = fakeRes();

    await listInstructions(req({}), res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(prismaMock.llmInstruction.findMany).not.toHaveBeenCalled();
  });

  it("scopes an org admin to platform-wide plus its own org", async () => {
    caller.ctx = orgAdmin(PUBLIC);
    const res = fakeRes();

    await listInstructions(req({}), res);

    expect(res.status).not.toHaveBeenCalled();
    expect(prismaMock.llmInstruction.findMany.mock.calls[0][0].where).toEqual({
      OR: [{ org_id: null }, { org_id: PUBLIC }],
    });
  });

  it("still gives staff with no active org the unfiltered view", async () => {
    caller.ctx = staff;
    const res = fakeRes();

    await listInstructions(req({}), res);

    expect(res.status).not.toHaveBeenCalled();
    expect(prismaMock.llmInstruction.findMany.mock.calls[0][0].where).toEqual(
      {},
    );
  });
});

describe("updateAssignment only uses a provider the org may use", () => {
  const put = (body: Record<string, unknown>) =>
    req({ params: { useCase: "agent_plan" }, body });

  it("refuses another org's provider with 403, and writes nothing", async () => {
    caller.ctx = orgAdmin(PUBLIC);
    prismaMock.llmProvider.findUnique.mockResolvedValue({
      id: "p-bouc",
      org_id: BOUC,
    });
    const res = fakeRes();

    await updateAssignment(put({ providerId: "p-bouc" }), res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(prismaMock.llmAssignment.create).not.toHaveBeenCalled();
    expect(prismaMock.llmAssignment.update).not.toHaveBeenCalled();
    expect(audit.mock.calls[0][1]).toMatchObject({
      action: "llm_assignment.update",
      outcome: "denied",
      reason: "provider belongs to another organization",
    });
  });

  it("refuses it for staff writing an org's assignment too", async () => {
    caller.ctx = staff;
    prismaMock.llmProvider.findUnique.mockResolvedValue({
      id: "p-bouc",
      org_id: BOUC,
    });
    const res = fakeRes();

    await updateAssignment(put({ providerId: "p-bouc", org_id: PUBLIC }), res);

    expect(res.status).toHaveBeenCalledWith(403);
  });

  it("accepts a platform-wide provider and the org's own", async () => {
    caller.ctx = orgAdmin(PUBLIC);
    for (const orgId of [null, PUBLIC]) {
      prismaMock.llmProvider.findUnique.mockResolvedValue({
        id: "p",
        org_id: orgId,
      });
      const res = fakeRes();
      await updateAssignment(put({ providerId: "p" }), res);
      expect(res.status).not.toHaveBeenCalled();
      expect(res.json).toHaveBeenCalled();
    }
    expect(prismaMock.llmAssignment.create).toHaveBeenCalledTimes(2);
  });

  it("refuses a non-staff caller whose token carries no org", async () => {
    caller.ctx = orgAdmin(null);
    const res = fakeRes();

    await updateAssignment(put({ model: "m" }), res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(prismaMock.llmAssignment.findFirst).not.toHaveBeenCalled();
  });
});
