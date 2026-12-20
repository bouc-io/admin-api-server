import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request, Response } from "express";

/**
 * LLM providers: list scoping per role, create/update/delete under the org
 * scope rules (bouc staff global vs active-org view, org admins pinned to
 * their org), key encryption and redaction, and the per-provider probe.
 */

const { mockPrisma, fakeReq, recordingRes, USER_CTX } = await vi.hoisted(
  () => import("../test/helpers"),
);

const prisma = vi.hoisted(() =>
  mockPrisma({
    llmProvider: ["findMany", "findUnique", "create", "update", "delete"],
  }),
);
const caller = vi.hoisted(() => ({
  ctx: null as Record<string, unknown> | null,
}));
const audit = vi.hoisted(() => vi.fn());
const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));

vi.mock("../lib/prisma", () => ({ prisma }));
vi.mock("axios", () => ({ default: http }));
vi.mock("../lib/audit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/audit")>()),
  audit,
}));
vi.mock("../services/encryptionService", () => ({
  encrypt: (s: string) => `enc:${s}`,
  decrypt: (s: string) => {
    if (s === "corrupt") throw new Error("bad tag");
    return s.replace(/^enc:/, "");
  },
}));
vi.mock("../lib/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/auth")>()),
  getUserContextFromRequest: () => caller.ctx,
}));

const c = await import("./llmProvidersController");

type Handler = (req: Request, res: Response) => Promise<unknown>;
async function call(
  handler: Handler,
  { body = {}, id = "p-1" }: { body?: unknown; id?: string } = {},
) {
  const r = recordingRes();
  await handler(fakeReq({ params: { id }, body }), r.res);
  return r;
}
const statusOf = (r: ReturnType<typeof recordingRes>) =>
  r.status.mock.calls[0]?.[0];
const bodyOf = (r: ReturnType<typeof recordingRes>) =>
  r.json.mock.calls[0]?.[0];

const T = new Date("2026-01-01T00:00:00Z");
const row = (over: Record<string, unknown> = {}) => ({
  id: "p-1",
  org_id: "org-1",
  name: "OpenAI",
  provider: "openai",
  api_endpoint: "https://api.openai.com/v1/",
  api_key_enc: "enc:sk-1",
  models: ["gpt-x"],
  is_active: true,
  created_at: T,
  updated_at: T,
  created_by: "u",
  ...over,
});
const STAFF = { ...USER_CTX, roles: ["bouc_admin"], activeOrgId: null };

beforeEach(() => {
  vi.clearAllMocks();
  http.get.mockReset();
  http.post.mockReset();
  caller.ctx = { ...USER_CTX };
  prisma.llmProvider.findUnique.mockResolvedValue(row());
});

describe("listProviders", () => {
  it.each([
    ["an org admin, pinned to their org", USER_CTX, { org_id: "org-1" }],
    ["bouc staff in the global view", STAFF, {}],
    [
      "bouc staff with an active org",
      { ...STAFF, activeOrgId: "org-7" },
      { org_id: "org-7" },
    ],
    ["no caller", null, {}],
  ])("scopes %s", async (_c, ctx, where) => {
    caller.ctx = ctx as Record<string, unknown> | null;
    prisma.llmProvider.findMany.mockResolvedValue([]);
    await call(c.listProviders);
    expect(prisma.llmProvider.findMany).toHaveBeenCalledWith({
      where,
      orderBy: { created_at: "asc" },
    });
  });

  it("returns the decrypted key with a set flag, never the ciphertext", async () => {
    prisma.llmProvider.findMany.mockResolvedValue([
      row(),
      row({ id: "p-2", api_key_enc: null }),
      row({ id: "p-3", api_key_enc: "corrupt" }),
    ]);
    const { providers } = bodyOf(await call(c.listProviders));
    expect(
      providers.map((p: Record<string, unknown>) => [p.api_key_set, p.api_key]),
    ).toEqual([
      [true, "sk-1"],
      [false, null],
      [true, null],
    ]);
    expect(providers[0]).not.toHaveProperty("api_key_enc");
  });

  it("answers 500 on a database error", async () => {
    prisma.llmProvider.findMany.mockRejectedValue(new Error("db"));
    expect(statusOf(await call(c.listProviders))).toBe(500);
  });
});

describe("createProvider", () => {
  const BODY = {
    name: "OpenAI",
    provider: "openai",
    api_endpoint: "https://api.openai.com/v1",
    api_key: "  sk-new  ",
    models: ["gpt-x"],
    is_active: true,
  };

  it("answers 401 without a token", async () => {
    caller.ctx = null;
    expect(statusOf(await call(c.createProvider, { body: BODY }))).toBe(401);
  });

  it.each([
    [{ ...BODY, name: "" }],
    [{ ...BODY, provider: undefined }],
    [{ ...BODY, api_endpoint: undefined }],
  ])("rejects missing fields (%o)", async (body) => {
    const r = await call(c.createProvider, { body });
    expect(statusOf(r)).toBe(400);
    expect(prisma.llmProvider.create).not.toHaveBeenCalled();
  });

  it("allows a boucio provider without an endpoint", async () => {
    prisma.llmProvider.create.mockResolvedValue(
      row({ provider: "boucio", api_key_enc: null }),
    );
    const r = await call(c.createProvider, {
      body: { name: "Cluster", provider: "boucio" },
    });
    expect(statusOf(r)).toBe(201);
    expect(prisma.llmProvider.create.mock.calls[0][0].data).toMatchObject({
      api_key_enc: null,
      models: [],
      is_active: false,
    });
    expect(audit.mock.calls[0][1].details).toMatchObject({
      api_endpoint: null,
      api_key_set: false,
    });
  });

  it("pins an org admin to their org and encrypts the trimmed key", async () => {
    prisma.llmProvider.create.mockResolvedValue(row());
    const r = await call(c.createProvider, {
      body: { ...BODY, org_id: "org-evil" },
    });

    expect(prisma.llmProvider.create.mock.calls[0][0].data).toMatchObject({
      org_id: "org-1",
      api_key_enc: "enc:sk-new",
      models: ["gpt-x"],
      is_active: true,
      created_by: USER_CTX.userId,
    });
    expect(statusOf(r)).toBe(201);
    expect(bodyOf(r)).not.toHaveProperty("api_key_enc");
    expect(audit.mock.calls[0][1]).toMatchObject({
      action: "llm_provider.create",
      outcome: "success",
      details: { api_key_set: true },
    });
    expect(JSON.stringify(audit.mock.calls)).not.toContain("sk-new");
  });

  it.each([
    ["an explicit org_id", { org_id: "org-5" }, null, "org-5"],
    ["the active org", {}, "org-7", "org-7"],
    ["nothing (global)", {}, null, null],
  ])("lets bouc staff target %s", async (_c, extra, active, expected) => {
    caller.ctx = { ...STAFF, activeOrgId: active };
    prisma.llmProvider.create.mockResolvedValue(row());
    await call(c.createProvider, { body: { ...BODY, ...extra } });
    expect(prisma.llmProvider.create.mock.calls[0][0].data.org_id).toBe(
      expected,
    );
  });

  it("answers 500 on a database error", async () => {
    prisma.llmProvider.create.mockRejectedValue(new Error("db"));
    expect(statusOf(await call(c.createProvider, { body: BODY }))).toBe(500);
  });
});

describe.each([
  ["updateProvider", c.updateProvider, "llm_provider.update"],
  ["deleteProvider", c.deleteProvider, "llm_provider.delete"],
  ["testProvider", c.testProvider, null],
] as const)("%s scope", (_name, handler, action) => {
  it("answers 401 without a token", async () => {
    caller.ctx = null;
    expect(statusOf(await call(handler))).toBe(401);
  });

  it("answers 404 for an unknown provider", async () => {
    prisma.llmProvider.findUnique.mockResolvedValue(null);
    expect(statusOf(await call(handler))).toBe(404);
  });

  it.each([
    ["an org admin on another org's provider", USER_CTX, "org-2"],
    ["an org admin on a global provider", USER_CTX, null],
    [
      "bouc staff in another org's view",
      { ...STAFF, activeOrgId: "org-7" },
      "org-1",
    ],
  ])("refuses %s", async (_c, ctx, providerOrg) => {
    caller.ctx = ctx as Record<string, unknown>;
    prisma.llmProvider.findUnique.mockResolvedValue(
      row({ org_id: providerOrg }),
    );
    const r = await call(handler);
    expect(statusOf(r)).toBe(403);
    expect(prisma.llmProvider.update).not.toHaveBeenCalled();
    expect(prisma.llmProvider.delete).not.toHaveBeenCalled();
    if (action)
      expect(audit.mock.calls[0][1]).toMatchObject({
        action,
        outcome: "denied",
      });
  });
});

describe("updateProvider", () => {
  it("lets bouc staff in the global view edit any provider, and audits changed fields", async () => {
    caller.ctx = STAFF;
    prisma.llmProvider.findUnique.mockResolvedValue(row({ org_id: "org-9" }));
    prisma.llmProvider.update.mockResolvedValue(row({ name: "Renamed" }));

    const r = await call(c.updateProvider, {
      body: {
        name: "Renamed",
        api_endpoint: "https://new",
        api_key: " sk-2 ",
        models: ["m"],
        is_active: false,
      },
    });

    expect(prisma.llmProvider.update.mock.calls[0][0]).toEqual({
      where: { id: "p-1" },
      data: {
        name: "Renamed",
        api_endpoint: "https://new",
        api_key_enc: "enc:sk-2",
        models: ["m"],
        is_active: false,
      },
    });
    expect(bodyOf(r)).toMatchObject({ name: "Renamed", api_key_set: true });
    expect(audit.mock.calls[0][1].details).toEqual({
      changed: ["name", "api_endpoint", "api_key", "models", "is_active"],
      api_endpoint: { from: "https://api.openai.com/v1/", to: "https://new" },
    });
  });

  it("keeps the key on an empty api_key and ignores bad types", async () => {
    prisma.llmProvider.update.mockResolvedValue(row());
    await call(c.updateProvider, {
      body: {
        provider: "azure",
        api_key: "  ",
        models: "x",
        is_active: "yes",
        api_endpoint: "https://api.openai.com/v1/",
      },
    });
    expect(prisma.llmProvider.update.mock.calls[0][0].data).toEqual({
      provider: "azure",
      api_endpoint: "https://api.openai.com/v1/",
    });
    expect(audit.mock.calls[0][1].details.changed).not.toContain("api_key");
    expect(audit.mock.calls[0][1].details).not.toHaveProperty("api_endpoint");
  });

  it("answers 500 on a database error", async () => {
    prisma.llmProvider.update.mockRejectedValue(new Error("db"));
    expect(statusOf(await call(c.updateProvider, { body: {} }))).toBe(500);
  });
});

describe("deleteProvider", () => {
  it("deletes an own-org provider and answers 204", async () => {
    const r = await call(c.deleteProvider);
    expect(prisma.llmProvider.delete).toHaveBeenCalledWith({
      where: { id: "p-1" },
    });
    expect(statusOf(r)).toBe(204);
    expect(audit.mock.calls[0][1]).toMatchObject({
      action: "llm_provider.delete",
      outcome: "success",
      subject: { name: "OpenAI" },
    });
  });

  it("answers 500 on a database error", async () => {
    prisma.llmProvider.delete.mockRejectedValue(new Error("db"));
    expect(statusOf(await call(c.deleteProvider))).toBe(500);
  });
});

describe("testProvider", () => {
  it("probes an OpenAI-style endpoint at /models with a bearer key", async () => {
    http.get.mockResolvedValue({ data: {} });
    const r = await call(c.testProvider);
    const [url, config] = http.get.mock.calls[0];
    expect(url).toBe("https://api.openai.com/v1/models");
    expect(config.headers).toEqual({ Authorization: "Bearer sk-1" });
    expect(bodyOf(r)).toEqual({
      success: true,
      latency_ms: expect.any(Number),
    });
  });

  it("probes without a key when none is stored", async () => {
    prisma.llmProvider.findUnique.mockResolvedValue(row({ api_key_enc: null }));
    http.get.mockResolvedValue({ data: {} });
    await call(c.testProvider);
    expect(http.get.mock.calls[0][1].headers).toEqual({});
  });

  it("probes Anthropic with a minimal message on its first model", async () => {
    prisma.llmProvider.findUnique.mockResolvedValue(
      row({
        provider: "anthropic",
        api_endpoint: "https://api.anthropic.com",
        models: ["claude-x"],
      }),
    );
    http.post.mockResolvedValue({ data: {} });
    await call(c.testProvider);
    const [url, body, config] = http.post.mock.calls[0];
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    expect(body).toMatchObject({ model: "claude-x", max_tokens: 1024 });
    expect(config.headers).toEqual({
      "x-api-key": "sk-1",
      "anthropic-version": "2023-06-01",
    });
  });

  it("falls back to a default Anthropic model and no key", async () => {
    prisma.llmProvider.findUnique.mockResolvedValue(
      row({ provider: "anthropic", models: [], api_key_enc: null }),
    );
    http.post.mockResolvedValue({ data: {} });
    await call(c.testProvider);
    expect(http.post.mock.calls[0][1].model).toMatch(/^claude-/);
    expect(http.post.mock.calls[0][2].headers).not.toHaveProperty("x-api-key");
  });

  it("probes Ollama at /api/tags", async () => {
    prisma.llmProvider.findUnique.mockResolvedValue(
      row({ provider: "ollama", api_endpoint: "http://ollama:11434" }),
    );
    http.get.mockResolvedValue({ data: {} });
    await call(c.testProvider);
    expect(http.get.mock.calls[0][0]).toBe("http://ollama:11434/api/tags");
  });

  it("probes boucio at the server's OLLAMA_URL, not the stored endpoint", async () => {
    const saved = process.env.OLLAMA_URL;
    process.env.OLLAMA_URL = "https://cluster-ollama/";
    prisma.llmProvider.findUnique.mockResolvedValue(
      row({ provider: "boucio", api_endpoint: "" }),
    );
    http.get.mockResolvedValue({ data: {} });
    await call(c.testProvider);
    expect(http.get.mock.calls[0][0]).toBe("https://cluster-ollama/api/tags");
    expect(http.get.mock.calls[0][1].headers).toEqual({});

    delete process.env.OLLAMA_URL;
    await call(c.testProvider);
    expect(http.get.mock.calls[1][0]).toBe("http://localhost:11434/api/tags");
    if (saved !== undefined) process.env.OLLAMA_URL = saved;
  });

  it.each([
    [
      { response: { data: { error: { message: "invalid x-api-key" } } } },
      "invalid x-api-key",
    ],
    [{ response: { data: { message: "quota" } } }, "quota"],
    [{ response: { data: { error: "denied" } } }, "denied"],
    [{ message: "ECONNREFUSED" }, "ECONNREFUSED"],
    [{}, "Unknown error"],
  ])(
    "reports a failed probe with the provider's own message (%o)",
    async (err, message) => {
      http.get.mockRejectedValue(err);
      const r = await call(c.testProvider);
      expect(statusOf(r)).toBeUndefined();
      expect(bodyOf(r)).toEqual({
        success: false,
        latency_ms: null,
        error: message,
      });
    },
  );
});
