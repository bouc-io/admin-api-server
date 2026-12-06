import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request, Response } from "express";

/**
 * Regression guard for Phase 9, step 9.4. Before it, `mcp_servers` had no org at
 * all: every enabled server was offered to every org's runs, and the config
 * answer listed every org's servers to any valid token. A server now belongs to
 * one org (`org_id`) or to every org (`org_id` null).
 *
 * The admin CRUD stays bouc_* only (route guard). Inside it, a staff member
 * viewing org A (the UI always sends X-Active-Org) works on A's servers and the
 * platform-wide ones, never on org B's.
 */
const findMany = vi.fn();
const findUnique = vi.fn();
const create = vi.fn();
const update = vi.fn();
const destroy = vi.fn();

const caller = vi.hoisted(() => ({
  ctx: {} as Record<string, unknown> | null,
}));

vi.mock("../lib/prisma", () => ({
  prisma: {
    mcpServer: { findMany, findUnique, create, update, delete: destroy },
  },
}));
vi.mock("../services/encryptionService", () => ({
  decrypt: () => "decrypted",
  encrypt: (v: string) => `enc:${v}`,
}));
vi.mock("../lib/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/auth")>();
  return {
    ...actual,
    getUserContextFromRequest: () => caller.ctx,
  };
});

const {
  listMcpServers,
  createMcpServer,
  updateMcpServer,
  deleteMcpServer,
  getMcpServersConfig,
  getMcpServersConfigInternal,
} = await import("./mcpServersController");

const ORG_A = "a0000000-0000-4000-8000-000000000001";
const ORG_B = "a0000000-0000-4000-8000-000000000002";

const staff = (activeOrgId: string | null) => {
  caller.ctx = {
    userId: "piuser-1",
    orgId: ORG_A,
    activeOrgId,
    roles: ["bouc_admin"],
    accessToken: "tok",
  };
};
const member = (orgId: string | null) => {
  caller.ctx = {
    userId: "u",
    orgId,
    activeOrgId: orgId,
    roles: ["org_user"],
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

const row = (org_id: string | null, over: Record<string, unknown> = {}) => ({
  id: "s1",
  org_id,
  name: "srv",
  url: "https://mcp.example",
  transport: "http",
  auth_token_enc: null,
  enabled: true,
  created_at: new Date(),
  updated_at: new Date(),
  created_by: null,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  findMany.mockResolvedValue([]);
  create.mockImplementation(async ({ data }) => row(data.org_id));
  update.mockImplementation(async ({ data }) => row(data.org_id ?? ORG_A));
  destroy.mockResolvedValue(row(ORG_A));
});

describe("admin list", () => {
  it("in an org view shows that org's servers and the platform-wide ones", async () => {
    staff(ORG_A);
    await listMcpServers(req(), fakeRes());

    expect(findMany.mock.calls[0][0].where).toEqual({
      OR: [{ org_id: ORG_A }, { org_id: null }],
    });
  });

  it("with no active org shows everything", async () => {
    staff(null);
    await listMcpServers(req(), fakeRes());

    expect(findMany.mock.calls[0][0].where).toEqual({});
  });
});

describe("admin create", () => {
  it("defaults to the org being viewed", async () => {
    staff(ORG_A);
    await createMcpServer(
      req({ body: { name: "n", url: "https://x" } }),
      fakeRes(),
    );

    expect(create.mock.calls[0][0].data.org_id).toBe(ORG_A);
  });

  it("can make a server platform-wide with org_id null", async () => {
    staff(ORG_A);
    await createMcpServer(
      req({ body: { name: "n", url: "https://x", org_id: null } }),
      fakeRes(),
    );

    expect(create.mock.calls[0][0].data.org_id).toBeNull();
  });

  it("refuses another org than the one being viewed, without a write", async () => {
    staff(ORG_A);
    const res = fakeRes();
    await createMcpServer(
      req({ body: { name: "n", url: "https://x", org_id: ORG_B } }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(403);
    expect(create).not.toHaveBeenCalled();
  });

  it("answers an unknown org with 400, not 500", async () => {
    staff(null);
    create.mockRejectedValueOnce({ code: "P2003" });
    const res = fakeRes();
    await createMcpServer(
      req({ body: { name: "n", url: "https://x", org_id: "nope" } }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(400);
  });

  it("refuses a non-staff caller even if the route guard were missing", async () => {
    member(ORG_A);
    const res = fakeRes();
    await createMcpServer(req({ body: { name: "n", url: "https://x" } }), res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(create).not.toHaveBeenCalled();
  });
});

describe("admin update and delete", () => {
  it("refuses to edit another org's server", async () => {
    staff(ORG_A);
    findUnique.mockResolvedValue(row(ORG_B));
    const res = fakeRes();
    await updateMcpServer(
      req({ params: { id: "s1" }, body: { name: "x" } }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(403);
    expect(update).not.toHaveBeenCalled();
  });

  it("refuses to move a server into another org", async () => {
    staff(ORG_A);
    findUnique.mockResolvedValue(row(ORG_A));
    const res = fakeRes();
    await updateMcpServer(
      req({ params: { id: "s1" }, body: { org_id: ORG_B } }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(403);
    expect(update).not.toHaveBeenCalled();
  });

  it("can scope a platform-wide server to the org being viewed", async () => {
    staff(ORG_A);
    findUnique.mockResolvedValue(row(null));
    await updateMcpServer(
      req({ params: { id: "s1" }, body: { org_id: ORG_A } }),
      fakeRes(),
    );

    expect(update.mock.calls[0][0].data.org_id).toBe(ORG_A);
  });

  it("leaves org_id alone when the body does not name it", async () => {
    staff(ORG_A);
    findUnique.mockResolvedValue(row(ORG_A));
    await updateMcpServer(
      req({ params: { id: "s1" }, body: { name: "renamed" } }),
      fakeRes(),
    );

    expect(update.mock.calls[0][0].data).not.toHaveProperty("org_id");
  });

  it("refuses to delete another org's server", async () => {
    staff(ORG_A);
    findUnique.mockResolvedValue(row(ORG_B));
    const res = fakeRes();
    await deleteMcpServer(req({ params: { id: "s1" } }), res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(destroy).not.toHaveBeenCalled();
  });
});

describe("config answers", () => {
  it("external: the caller's org (from the token) plus platform-wide", async () => {
    member(ORG_B);
    await getMcpServersConfig(req(), fakeRes());

    expect(findMany.mock.calls[0][0].where).toEqual({
      enabled: true,
      OR: [{ org_id: null }, { org_id: ORG_B }],
    });
  });

  it("external: a caller with no org sees platform-wide servers only", async () => {
    member(null);
    await getMcpServersConfig(req(), fakeRes());

    expect(findMany.mock.calls[0][0].where).toEqual({
      enabled: true,
      OR: [{ org_id: null }],
    });
  });

  it("internal: every org's servers, each carrying its org_id", async () => {
    caller.ctx = null;
    findMany.mockResolvedValue([row(ORG_A), row(null, { id: "s2" })]);
    const res = fakeRes();
    await getMcpServersConfigInternal(req(), res);

    expect(findMany.mock.calls[0][0].where).toEqual({ enabled: true });
    const body = vi.mocked(res.json).mock.calls[0][0] as {
      servers: Array<{ org_id: string | null }>;
    };
    expect(body.servers.map((s) => s.org_id)).toEqual([ORG_A, null]);
  });
});
