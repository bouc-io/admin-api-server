import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request, Response } from "express";

/**
 * Global and org-level instructions: list scoping, create (org pinning and the
 * platform-wide rule), the mutate rules per role for update/delete/toggle, and
 * the internal active-instructions feed.
 */

const { mockPrisma, fakeReq, recordingRes, USER_CTX } = await vi.hoisted(
  () => import("../test/helpers"),
);

const prisma = vi.hoisted(() =>
  mockPrisma({
    llmInstruction: ["findMany", "findUnique", "create", "update", "delete"],
    organization: ["findUnique"],
  }),
);
const caller = vi.hoisted(() => ({
  ctx: null as Record<string, unknown> | null,
}));
const audit = vi.hoisted(() => vi.fn());

vi.mock("../lib/prisma", () => ({ prisma }));
vi.mock("../lib/audit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/audit")>()),
  audit,
}));
vi.mock("../lib/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/auth")>()),
  getUserContextFromRequest: () => caller.ctx,
}));

const c = await import("./instructionsController");

type Handler = (req: Request, res: Response) => Promise<unknown>;
async function call(handler: Handler, body: unknown = {}, id = "i-1") {
  const r = recordingRes();
  await handler(fakeReq({ params: { id }, body }), r.res);
  return r;
}
const statusOf = (r: ReturnType<typeof recordingRes>) =>
  r.status.mock.calls[0]?.[0];
const bodyOf = (r: ReturnType<typeof recordingRes>) =>
  r.json.mock.calls[0]?.[0];

const STAFF = { ...USER_CTX, roles: ["bouc_admin"], activeOrgId: null };
const row = (over: Record<string, unknown> = {}) => ({
  id: "i-1",
  org_id: "org-1",
  title: "Be brief",
  content: "c",
  priority: 0,
  is_active: true,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  caller.ctx = { ...USER_CTX };
  prisma.llmInstruction.findUnique.mockResolvedValue(row());
  prisma.organization.findUnique.mockResolvedValue({ id: "org-1" });
});

describe("listInstructions", () => {
  it("answers 401 without a token", async () => {
    caller.ctx = null;
    expect(statusOf(await call(c.listInstructions))).toBe(401);
  });

  it("refuses a non-staff token that carries no org", async () => {
    caller.ctx = { ...USER_CTX, orgId: null, activeOrgId: null };
    expect(statusOf(await call(c.listInstructions))).toBe(403);
    expect(prisma.llmInstruction.findMany).not.toHaveBeenCalled();
  });

  it.each([
    [
      "an org admin: global plus own org",
      USER_CTX,
      { OR: [{ org_id: null }, { org_id: "org-1" }] },
    ],
    ["bouc staff in the global view: everything", STAFF, {}],
  ])("scopes %s", async (_c, ctx, where) => {
    caller.ctx = ctx;
    prisma.llmInstruction.findMany.mockResolvedValue([row()]);
    const r = await call(c.listInstructions);
    expect(prisma.llmInstruction.findMany.mock.calls[0][0].where).toEqual(
      where,
    );
    expect(bodyOf(r)).toEqual({ instructions: [row()] });
  });

  it("answers 500 on a database error", async () => {
    prisma.llmInstruction.findMany.mockRejectedValue(new Error("db"));
    expect(statusOf(await call(c.listInstructions))).toBe(500);
  });
});

describe("createInstruction", () => {
  const BODY = { title: "Be brief", content: "c" };

  it("answers 401 without a token", async () => {
    caller.ctx = null;
    expect(statusOf(await call(c.createInstruction, BODY))).toBe(401);
  });

  it.each([[{ title: "t" }], [{ content: "c" }]])(
    "requires title and content (%o)",
    async (body) => {
      expect(statusOf(await call(c.createInstruction, body))).toBe(400);
    },
  );

  it("refuses a platform-wide create from a non-staff token without an org", async () => {
    caller.ctx = { ...USER_CTX, orgId: null };
    const r = await call(c.createInstruction, BODY);
    expect(statusOf(r)).toBe(403);
    expect(audit.mock.calls[0][1]).toMatchObject({
      outcome: "denied",
      reason: "no organization on the caller's token",
    });
  });

  it("pins an org admin to their org, ignoring the body's org_id, with defaults", async () => {
    prisma.llmInstruction.create.mockResolvedValue(row());
    const r = await call(c.createInstruction, { ...BODY, org_id: "org-9" });

    expect(prisma.organization.findUnique).toHaveBeenCalledWith({
      where: { id: "org-1" },
      select: { id: true },
    });
    expect(prisma.llmInstruction.create.mock.calls[0][0].data).toEqual({
      title: "Be brief",
      content: "c",
      priority: 0,
      is_active: true,
      created_by: USER_CTX.userId,
      org_id: "org-1",
    });
    expect(statusOf(r)).toBe(201);
    expect(audit.mock.calls[0][1].details).toEqual({ platform_wide: false });
  });

  it("lets bouc staff create a platform-wide instruction with explicit values", async () => {
    caller.ctx = STAFF;
    prisma.llmInstruction.create.mockResolvedValue(row({ org_id: null }));
    await call(c.createInstruction, {
      ...BODY,
      priority: 5,
      is_active: false,
    });

    expect(prisma.organization.findUnique).not.toHaveBeenCalled();
    const data = prisma.llmInstruction.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ priority: 5, is_active: false });
    expect(data).not.toHaveProperty("org_id");
    expect(audit.mock.calls[0][1].details).toEqual({ platform_wide: true });
  });

  it("lets bouc staff target an org by body or by active org", async () => {
    prisma.llmInstruction.create.mockResolvedValue(row());
    caller.ctx = STAFF;
    await call(c.createInstruction, { ...BODY, org_id: "org-5" });
    caller.ctx = { ...STAFF, activeOrgId: "org-7" };
    await call(c.createInstruction, BODY);
    expect(
      prisma.llmInstruction.create.mock.calls.map(([a]) => a.data.org_id),
    ).toEqual(["org-5", "org-7"]);
  });

  it("answers 500 on a database error", async () => {
    prisma.llmInstruction.create.mockRejectedValue(new Error("db"));
    expect(statusOf(await call(c.createInstruction, BODY))).toBe(500);
  });
});

describe.each([
  ["updateInstruction", c.updateInstruction, "instruction.update"],
  ["deleteInstruction", c.deleteInstruction, "instruction.delete"],
  ["toggleInstruction", c.toggleInstruction, "instruction.toggle"],
] as const)("%s", (_name, handler, action) => {
  it("answers 401 without a token", async () => {
    caller.ctx = null;
    expect(statusOf(await call(handler))).toBe(401);
  });

  it("answers 404 for an unknown instruction", async () => {
    prisma.llmInstruction.findUnique.mockResolvedValue(null);
    expect(statusOf(await call(handler))).toBe(404);
  });

  it.each([
    ["an org admin on a global instruction", USER_CTX, null],
    ["an org admin on another org's instruction", USER_CTX, "org-2"],
    [
      "bouc staff viewing another org",
      { ...STAFF, activeOrgId: "org-7" },
      "org-1",
    ],
  ])("refuses %s, and audits it", async (_c, ctx, orgId) => {
    caller.ctx = ctx;
    prisma.llmInstruction.findUnique.mockResolvedValue(row({ org_id: orgId }));
    expect(statusOf(await call(handler))).toBe(403);
    expect(prisma.llmInstruction.update).not.toHaveBeenCalled();
    expect(prisma.llmInstruction.delete).not.toHaveBeenCalled();
    expect(audit.mock.calls[0][1]).toMatchObject({ action, outcome: "denied" });
  });

  it.each([
    ["bouc staff in the global view", STAFF, "org-2"],
    [
      "bouc staff on a global instruction",
      { ...STAFF, activeOrgId: "org-7" },
      null,
    ],
    [
      "bouc staff in the instruction's org",
      { ...STAFF, activeOrgId: "org-7" },
      "org-7",
    ],
    ["an org admin in their own org", USER_CTX, "org-1"],
  ])("allows %s", async (_c, ctx, orgId) => {
    caller.ctx = ctx;
    prisma.llmInstruction.findUnique.mockResolvedValue(row({ org_id: orgId }));
    prisma.llmInstruction.update.mockResolvedValue(row({ is_active: false }));
    const r = await call(handler);
    expect(statusOf(r) ?? 200).toBeLessThan(300);
    expect(audit.mock.calls[0][1]).toMatchObject({
      action,
      outcome: "success",
    });
  });

  it("answers 500 on a database error", async () => {
    prisma.llmInstruction.findUnique.mockRejectedValue(new Error("db"));
    expect(statusOf(await call(handler))).toBe(500);
  });
});

describe("mutations", () => {
  it("updates only the fields given, with their types checked", async () => {
    prisma.llmInstruction.update.mockResolvedValue(row({ title: "New" }));
    const r = await call(c.updateInstruction, {
      title: "New",
      content: "x",
      priority: "high",
      is_active: false,
    });
    expect(prisma.llmInstruction.update.mock.calls[0][0].data).toEqual({
      title: "New",
      content: "x",
      is_active: false,
    });
    expect(bodyOf(r)).toMatchObject({ title: "New" });
    expect(audit.mock.calls[0][1].details.changed).toEqual(
      expect.arrayContaining(["title", "content", "is_active"]),
    );
  });

  it("writes a numeric priority", async () => {
    prisma.llmInstruction.update.mockResolvedValue(row());
    await call(c.updateInstruction, { priority: 3 });
    expect(prisma.llmInstruction.update.mock.calls[0][0].data).toEqual({
      priority: 3,
    });
  });

  it("deletes and answers 204", async () => {
    const r = await call(c.deleteInstruction);
    expect(prisma.llmInstruction.delete).toHaveBeenCalledWith({
      where: { id: "i-1" },
    });
    expect(statusOf(r)).toBe(204);
  });

  it("toggles is_active from its stored value", async () => {
    prisma.llmInstruction.update.mockResolvedValue(row({ is_active: false }));
    const r = await call(c.toggleInstruction);
    expect(prisma.llmInstruction.update.mock.calls[0][0].data).toEqual({
      is_active: false,
    });
    expect(audit.mock.calls[0][1].details).toEqual({ is_active: false });
    expect(bodyOf(r)).toMatchObject({ is_active: false });
  });
});

describe("listActiveInstructions", () => {
  it("returns active global plus own-org instructions", async () => {
    prisma.llmInstruction.findMany.mockResolvedValue([]);
    await call(c.listActiveInstructions);
    expect(prisma.llmInstruction.findMany.mock.calls[0][0].where).toEqual({
      is_active: true,
      OR: [{ org_id: null }, { org_id: "org-1" }],
    });
  });

  it("returns only global instructions without a caller org", async () => {
    caller.ctx = null;
    prisma.llmInstruction.findMany.mockResolvedValue([]);
    await call(c.listActiveInstructions);
    expect(prisma.llmInstruction.findMany.mock.calls[0][0].where).toEqual({
      is_active: true,
      OR: [{ org_id: null }],
    });
  });

  it("answers 500 on a database error", async () => {
    prisma.llmInstruction.findMany.mockRejectedValue(new Error("db"));
    expect(statusOf(await call(c.listActiveInstructions))).toBe(500);
  });
});
