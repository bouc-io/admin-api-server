import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  afterAll,
  beforeEach,
} from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * The assembled app over a real socket: public endpoints (health, metrics,
 * OpenAPI, Swagger UI), the token and role gates in front of /v1/admin, the
 * mounting of every admin router, schema validation through the global error
 * handler, and the 404 handler. Controllers are covered by their own tests;
 * here a 2xx only proves the route is wired.
 */

const prisma = vi.hoisted(() => {
  const list = () => vi.fn().mockResolvedValue([]);
  return {
    $queryRaw: vi.fn(),
    llmInstruction: { findMany: list() },
    llmProvider: { findMany: list() },
    llmAssignment: { findMany: list() },
    mcpServer: { findMany: list() },
    organization: {
      findMany: list(),
      findUnique: vi.fn().mockResolvedValue({ id: "org-1", sso_config: null }),
    },
    organizationMember: { findMany: list() },
  };
});

vi.mock("./lib/prisma", () => ({ prisma }));
vi.mock("./lib/tokenVerifier", () => ({
  // A token is "<role>" or "<role>@<org>"; "bad" fails verification and
  // "anon" verifies without a preferred_username.
  verifyAccessToken: async (token: string) => {
    if (token === "bad") return { ok: false, reason: "signature" };
    if (token === "anon") return { ok: true, payload: {}, alg: "RS256" };
    const [role, org] = token.split("@");
    return {
      ok: true,
      alg: "RS256",
      payload: {
        preferred_username: `${role}-user`,
        org_id: org ?? "org-1",
        realm_access: { roles: [role] },
      },
    };
  },
}));

const { default: app } = await import("./app");

let server: Server;
let base: string;

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server = app.listen(0, resolve);
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.close();
});
beforeEach(() => {
  prisma.$queryRaw.mockReset();
  for (const v of ["AGENT_API_URL", "MEMORY_API_URL", "OLLAMA_URL"])
    delete process.env[v];
});

async function hit(
  path: string,
  {
    token,
    method = "GET",
    body,
  }: { token?: string; method?: string; body?: unknown } = {},
) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token && { Authorization: `Bearer ${token}` }),
      ...(body !== undefined && { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON (metrics, Swagger UI)
  }
  return { status: res.status, text, json: json as Record<string, unknown> };
}

describe("public endpoints", () => {
  it.each([
    ["/health", { status: "ok" }],
    ["/health/live", { status: "live" }],
  ])("%s answers without a database", async (path, body) => {
    const r = await hit(path);
    expect(r.status).toBe(200);
    expect(r.json).toEqual(body);
  });

  it("reports ready and healthy when the database answers", async () => {
    prisma.$queryRaw.mockResolvedValue([{ "?column?": 1 }]);
    expect((await hit("/health/ready")).json).toEqual({ status: "ready" });
    const detailed = await hit("/health/detailed");
    expect(detailed.status).toBe(200);
    expect(detailed.json).toMatchObject({
      status: "healthy",
      checks: { database: { status: "healthy" } },
    });
  });

  it("reports not ready and unhealthy when the database is down", async () => {
    prisma.$queryRaw.mockRejectedValue(new Error("connection refused"));
    const ready = await hit("/health/ready");
    expect(ready.status).toBe(503);
    const detailed = await hit("/health/detailed");
    expect(detailed.status).toBe(503);
    expect(detailed.json).toMatchObject({
      status: "unhealthy",
      checks: { database: { error: "connection refused" } },
    });
  });

  it("names a non-Error database failure", async () => {
    prisma.$queryRaw.mockRejectedValue("nope");
    const detailed = await hit("/health/detailed");
    expect(detailed.json).toMatchObject({
      checks: { database: { error: "Unknown error" } },
    });
  });

  it("serves the OpenAPI spec, Swagger UI and Prometheus metrics", async () => {
    expect((await hit("/openapi.json")).json).toHaveProperty("openapi");
    const ui = await hit("/api-docs/");
    expect(ui.status).toBe(200);
    expect(ui.text).toContain("swagger-ui");
    const metrics = await hit("/metrics");
    expect(metrics.status).toBe(200);
    expect(metrics.text).toMatch(/^# HELP/m);
  });

  it("answers an unknown route with the 404 envelope", async () => {
    const r = await hit("/nope", { token: "bouc_admin" });
    expect(r.status).toBe(404);
    expect(r.json).toEqual({
      error: { code: "NOT_FOUND", message: "Route not found: GET /nope" },
    });
  });
});

describe("token and role gates", () => {
  it.each([
    ["no token", undefined, 401],
    ["a token that fails verification", "bad", 401],
    ["a verified token without a username", "anon", 401],
    ["a role without admin portal access", "org_user", 403],
    ["an admin role", "org_admin", 200],
  ])("/v1/admin/instructions with %s answers %i", async (_c, token, status) => {
    expect((await hit("/v1/admin/instructions", { token })).status).toBe(
      status,
    );
  });

  it("serves /v1/admin/me to any verified user, ahead of the admin guard", async () => {
    const r = await hit("/v1/admin/me", { token: "org_user" });
    expect(r.status).toBe(200);
  });

  it("serves /v1/admin/health to any verified user, ahead of the admin guard", async () => {
    const r = await hit("/v1/admin/health", { token: "org_user" });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({
      status: "ok",
      name: "bouc.io-admin-api-server",
      version: expect.any(String),
    });
    // The same user is still stopped by the guard on the routes after it.
    expect(
      (await hit("/v1/admin/instructions", { token: "org_user" })).status,
    ).toBe(403);
  });

  it("answers /v1/admin/health with 401 without a token", async () => {
    expect((await hit("/v1/admin/health")).status).toBe(401);
  });

  it("keeps a finer per-router guard behind the global one", async () => {
    expect(
      (await hit("/v1/admin/llm-providers", { token: "org_admin" })).status,
    ).toBe(403);
  });
});

describe("admin routers are mounted", () => {
  it.each([
    "/v1/admin/instructions",
    "/v1/admin/llm-providers",
    "/v1/admin/llm-assignments",
    "/v1/admin/organizations",
    "/v1/admin/organizations/org-1/members",
    "/v1/admin/organizations/org-1/sso",
    "/v1/admin/mcp-servers",
    "/v1/admin/system/health",
  ])("GET %s", async (path) => {
    const r = await hit(path, { token: "bouc_admin" });
    expect(r.status).toBe(200);
  });

  it("aggregates downstream health with nothing configured", async () => {
    const r = await hit("/v1/admin/system/health", { token: "bouc_admin" });
    expect(r.json).toMatchObject({ overall: "healthy" });
  });

  it.each([
    ["POST", "/v1/admin/instructions"],
    ["PUT", "/v1/admin/instructions/i-1"],
    ["POST", "/v1/admin/llm-providers"],
    ["PUT", "/v1/admin/llm-providers/p-1"],
    ["PUT", "/v1/admin/llm-assignments/chatbot"],
    ["POST", "/v1/admin/organizations"],
    ["PUT", "/v1/admin/organizations/org-1"],
    ["POST", "/v1/admin/organizations/org-1/members"],
    ["PUT", "/v1/admin/organizations/org-1/members/m-1"],
    ["PUT", "/v1/admin/organizations/org-1/sso"],
    ["POST", "/v1/admin/mcp-servers"],
    ["PUT", "/v1/admin/mcp-servers/s-1"],
  ])(
    "%s %s rejects a non-object body with a validation error",
    async (method, path) => {
      const r = await hit(path, { token: "bouc_admin", method, body: [] });
      expect(r.status).toBe(400);
      expect(r.json).toMatchObject({
        error: { code: "VALIDATION_ERROR", details: expect.any(Array) },
      });
    },
  );
});
