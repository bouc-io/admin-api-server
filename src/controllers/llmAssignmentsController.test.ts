import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request, Response } from "express";

/**
 * LLM assignments: list scoping per role, the use-case and org guards on
 * update, create vs update of the row, the cross-org provider refusal, and the
 * org-then-global resolution of the config feed (with and without the key).
 */

const { mockPrisma, fakeReq, recordingRes, USER_CTX } = await vi.hoisted(
  () => import("../test/helpers"),
);

const prisma = vi.hoisted(() =>
  mockPrisma({
    llmAssignment: ["findMany", "findFirst", "create", "update"],
    llmProvider: ["findUnique"],
  }),
);
const caller = vi.hoisted(() => ({
  ctx: null as Record<string, unknown> | null,
}));
const audit = vi.hoisted(() => vi.fn());

vi.mock("../lib/prisma", () => ({ prisma }));
vi.mock("../lib/audit", () => ({ audit }));
vi.mock("../services/encryptionService", () => ({
  decrypt: (s: string) => {
    if (s === "corrupt") throw new Error("bad tag");
    return `plain-${s}`;
  },
}));
vi.mock("../lib/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/auth")>()),
  getUserContextFromRequest: () => caller.ctx,
}));

const c = await import("./llmAssignmentsController");

type Handler = (req: Request, res: Response) => Promise<unknown>;
async function call(handler: Handler, body: unknown = {}, useCase = "chatbot") {
  const r = recordingRes();
  await handler(fakeReq({ params: { useCase }, body }), r.res);
  return r;
}
const statusOf = (r: ReturnType<typeof recordingRes>) =>
  r.status.mock.calls[0]?.[0];
const bodyOf = (r: ReturnType<typeof recordingRes>) =>
  r.json.mock.calls[0]?.[0];

const STAFF = { ...USER_CTX, roles: ["bouc_admin"], activeOrgId: null };

beforeEach(() => {
  vi.clearAllMocks();
  prisma.llmAssignment.findFirst.mockReset();
  caller.ctx = { ...USER_CTX };
  prisma.llmProvider.findUnique.mockResolvedValue({ id: "p-1", org_id: null });
  prisma.llmAssignment.create.mockImplementation(async ({ data }) => ({
    id: "a-new",
    ...data,
  }));
  prisma.llmAssignment.update.mockImplementation(async ({ data }) => ({
    id: "a-1",
    provider_id: "p-old",
    model: "m-old",
    ...data,
  }));
});

describe("listAssignments", () => {
  it.each([
    ["an org admin", USER_CTX, { org_id: "org-1" }],
    ["bouc staff, global view", STAFF, {}],
    [
      "bouc staff, active org",
      { ...STAFF, activeOrgId: "org-7" },
      { org_id: "org-7" },
    ],
    ["no caller", null, {}],
  ])("scopes %s", async (_c, ctx, where) => {
    caller.ctx = ctx;
    prisma.llmAssignment.findMany.mockResolvedValue([{ id: "a-1" }]);
    const r = await call(c.listAssignments);
    expect(prisma.llmAssignment.findMany.mock.calls[0][0].where).toEqual(where);
    expect(bodyOf(r)).toEqual({ assignments: [{ id: "a-1" }] });
  });

  it("answers 500 on a database error", async () => {
    prisma.llmAssignment.findMany.mockRejectedValue(new Error("db"));
    expect(statusOf(await call(c.listAssignments))).toBe(500);
  });
});

describe("updateAssignment", () => {
  it("answers 401 without a token", async () => {
    caller.ctx = null;
    expect(statusOf(await call(c.updateAssignment))).toBe(401);
  });

  it("rejects an unknown use case", async () => {
    const r = await call(c.updateAssignment, {}, "poetry");
    expect(statusOf(r)).toBe(400);
    expect(bodyOf(r).error.message).toMatch(/^useCase must be one of/);
  });

  it("refuses a non-staff token without an org", async () => {
    caller.ctx = { ...USER_CTX, orgId: null };
    expect(statusOf(await call(c.updateAssignment))).toBe(403);
    expect(audit.mock.calls[0][1].reason).toBe(
      "no organization on the caller's token",
    );
  });

  it("rejects an unknown provider", async () => {
    prisma.llmProvider.findUnique.mockResolvedValue(null);
    const r = await call(c.updateAssignment, { providerId: "p-x" });
    expect(statusOf(r)).toBe(400);
    expect(bodyOf(r).error.message).toBe("Provider not found");
  });

  it("refuses another org's provider", async () => {
    prisma.llmProvider.findUnique.mockResolvedValue({
      id: "p-2",
      org_id: "org-2",
    });
    const r = await call(c.updateAssignment, { providerId: "p-2" });
    expect(statusOf(r)).toBe(403);
    expect(audit.mock.calls[0][1]).toMatchObject({
      outcome: "denied",
      reason: "provider belongs to another organization",
    });
    expect(prisma.llmAssignment.findFirst).not.toHaveBeenCalled();
  });

  it("creates the org's assignment when none exists", async () => {
    prisma.llmAssignment.findFirst.mockResolvedValue(null);
    prisma.llmProvider.findUnique.mockResolvedValue({
      id: "p-1",
      org_id: "org-1",
    });
    const r = await call(c.updateAssignment, {
      providerId: "p-1",
      model: "m1",
      enableReasoning: true,
      org_id: "org-evil",
    });

    expect(prisma.llmAssignment.findFirst).toHaveBeenCalledWith({
      where: { use_case: "chatbot", org_id: "org-1" },
    });
    expect(prisma.llmAssignment.create.mock.calls[0][0].data).toEqual({
      use_case: "chatbot",
      org_id: "org-1",
      provider_id: "p-1",
      model: "m1",
      enable_reasoning: true,
    });
    expect(bodyOf(r)).toMatchObject({ id: "a-new" });
    expect(audit.mock.calls[0][1].details).toEqual({
      created: true,
      provider_id: { from: null, to: "p-1" },
      model: { from: null, to: "m1" },
    });
  });

  it("creates with nulls and defaults when the body is empty", async () => {
    prisma.llmAssignment.findFirst.mockResolvedValue(null);
    await call(c.updateAssignment, {});
    expect(prisma.llmProvider.findUnique).not.toHaveBeenCalled();
    expect(prisma.llmAssignment.create.mock.calls[0][0].data).toMatchObject({
      provider_id: null,
      model: null,
      enable_reasoning: false,
    });
  });

  it("updates only the given fields of an existing row; empty strings clear", async () => {
    prisma.llmAssignment.findFirst.mockResolvedValue({
      id: "a-1",
      provider_id: "p-old",
      model: "m-old",
    });
    await call(c.updateAssignment, { providerId: "", model: "" });
    expect(prisma.llmAssignment.update.mock.calls[0][0].data).toEqual({
      provider_id: null,
      model: null,
    });
    expect(audit.mock.calls[0][1].details).toMatchObject({
      created: false,
      provider_id: { from: "p-old", to: null },
    });
  });

  it("updates only enable_reasoning when that is all that is given", async () => {
    prisma.llmAssignment.findFirst.mockResolvedValue({ id: "a-1" });
    await call(c.updateAssignment, { enableReasoning: false });
    expect(prisma.llmAssignment.update.mock.calls[0][0].data).toEqual({
      enable_reasoning: false,
    });
  });

  it.each([
    ["an explicit org_id", { org_id: "org-5" }, null, "org-5"],
    ["the active org", {}, "org-7", "org-7"],
    ["the platform-wide row", {}, null, null],
  ])("lets bouc staff write %s", async (_c, extra, active, orgId) => {
    caller.ctx = { ...STAFF, activeOrgId: active };
    prisma.llmAssignment.findFirst.mockResolvedValue(null);
    await call(c.updateAssignment, extra, "agent_plan");
    expect(prisma.llmAssignment.findFirst).toHaveBeenCalledWith({
      where: { use_case: "agent_plan", org_id: orgId },
    });
  });

  it("answers 500 on a database error", async () => {
    prisma.llmAssignment.findFirst.mockRejectedValue(new Error("db"));
    expect(statusOf(await call(c.updateAssignment))).toBe(500);
  });
});

describe.each([
  ["getAssignmentConfig", c.getAssignmentConfig, false],
  ["getAssignmentConfigInternal", c.getAssignmentConfigInternal, true],
] as const)("%s", (_name, handler, withKey) => {
  const PROVIDER = {
    id: "p-1",
    name: "OpenAI",
    provider: "openai",
    api_endpoint: "https://api",
    api_key_enc: "enc",
  };
  const assignment = (over: Record<string, unknown> = {}) => ({
    use_case: "chatbot",
    org_id: "org-1",
    model: "m",
    enable_reasoning: false,
    provider: PROVIDER,
    ...over,
  });

  it("prefers the caller's org assignment", async () => {
    prisma.llmAssignment.findFirst.mockResolvedValueOnce(assignment());
    const r = await call(handler);
    expect(prisma.llmAssignment.findFirst).toHaveBeenCalledTimes(1);
    expect(prisma.llmAssignment.findFirst.mock.calls[0][0].where).toEqual({
      use_case: "chatbot",
      org_id: "org-1",
    });
    expect(bodyOf(r).provider).toEqual({
      id: "p-1",
      name: "OpenAI",
      provider: "openai",
      api_endpoint: "https://api",
      ...(withKey ? { api_key: "plain-enc" } : { api_key_set: true }),
    });
  });

  it("falls back to the global assignment", async () => {
    prisma.llmAssignment.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(assignment({ org_id: null }));
    const r = await call(handler);
    expect(prisma.llmAssignment.findFirst.mock.calls[1][0].where).toEqual({
      use_case: "chatbot",
      org_id: null,
    });
    expect(bodyOf(r).org_id).toBeNull();
  });

  it("goes straight to the global row when the caller has no org", async () => {
    caller.ctx = null;
    prisma.llmAssignment.findFirst.mockResolvedValueOnce(
      assignment({ provider: null }),
    );
    const r = await call(handler);
    expect(prisma.llmAssignment.findFirst).toHaveBeenCalledTimes(1);
    expect(bodyOf(r).provider).toBeNull();
  });

  it("answers 404 when neither exists", async () => {
    prisma.llmAssignment.findFirst.mockResolvedValue(null);
    expect(statusOf(await call(handler))).toBe(404);
  });

  it.each([
    ["no stored key", null],
    ["an undecryptable key", "corrupt"],
  ])("reports %s as absent", async (_c, enc) => {
    prisma.llmAssignment.findFirst.mockResolvedValueOnce(
      assignment({ provider: { ...PROVIDER, api_key_enc: enc } }),
    );
    const provider = bodyOf(await call(handler)).provider;
    if (withKey) expect(provider.api_key).toBeNull();
    else expect(provider.api_key_set).toBe(enc !== null);
  });

  it("answers 500 on a database error", async () => {
    prisma.llmAssignment.findFirst.mockRejectedValue(new Error("db"));
    expect(statusOf(await call(handler))).toBe(500);
  });
});
