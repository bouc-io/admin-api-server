import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  afterAll,
  beforeEach,
} from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Regression guard for Phase 9: /v1/config/llm-assignment returned the org's
 * DECRYPTED provider API key to any valid token (public_user included), and
 * /v1/config/mcp-servers returned every decrypted MCP bearer token with no token
 * at all.
 *
 * The external /v1/config answers must never carry a secret, whatever field it
 * hides in: the test scans the whole JSON for the decrypted value, not only for
 * the field name, so a future rename cannot bring it back. The secrets live only
 * under /v1/config/internal, whose real gate is the Istio policy (workload
 * identity); here we pin the app-level half and the mount order.
 */
const SECRET = "decrypted-secret-value-do-not-leak";
const ORG = "a0000000-0000-4000-8000-000000000001";

const findFirst = vi.fn();
const findMany = vi.fn();

vi.mock("../lib/prisma", () => ({
  prisma: {
    llmAssignment: { findFirst },
    mcpServer: { findMany },
  },
}));
vi.mock("../services/encryptionService", () => ({
  decrypt: () => SECRET,
  encrypt: (v: string) => `enc:${v}`,
}));

const { default: configRoutes } = await import("./configRoutes");
const { default: internalConfigRoutes } =
  await import("./internalConfigRoutes");

let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
  // Stand-in for the `authenticate` middleware: a request carrying the test
  // header gets a verified context, any other request gets none.
  app.use((req, _res, next) => {
    if (req.headers["x-test-user"]) {
      (req as unknown as { userContext: unknown }).userContext = {
        userId: "piuser-1",
        orgId: ORG,
        activeOrgId: ORG,
        roles: ["org_user"],
        accessToken: "tok",
        sub: null,
        sid: null,
        azp: null,
      };
    }
    next();
  });
  // Same order as app.ts.
  app.use("/v1/config/internal", internalConfigRoutes);
  app.use("/v1/config", configRoutes);
  await new Promise<void>((resolve) => {
    server = app.listen(0, resolve);
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
});

beforeEach(() => {
  vi.clearAllMocks();
  findFirst.mockResolvedValue({
    use_case: "agent_plan",
    org_id: ORG,
    model: "m",
    enable_reasoning: false,
    provider: {
      id: "p1",
      name: "Provider",
      provider: "openai",
      api_endpoint: "https://llm.example",
      api_key_enc: "iv:tag:ct",
    },
  });
  findMany.mockResolvedValue([
    {
      id: "s1",
      name: "Server",
      url: "https://mcp.example",
      transport: "http",
      auth_token_enc: "iv:tag:ct",
      enabled: true,
    },
  ]);
});

const get = async (path: string, withUser: boolean) => {
  const res = await fetch(`${base}${path}`, {
    headers: withUser ? { "x-test-user": "1" } : {},
  });
  return { status: res.status, text: await res.text() };
};

describe("external /v1/config answers carry no secret", () => {
  it("llm-assignment: no api_key, no decrypted value, api_key_set instead", async () => {
    const { status, text } = await get(
      "/v1/config/llm-assignment/agent_plan",
      true,
    );

    expect(status).toBe(200);
    expect(text).not.toContain(SECRET);
    const body = JSON.parse(text);
    expect(body.provider).not.toHaveProperty("api_key");
    expect(body.provider.api_key_set).toBe(true);
  });

  it("mcp-servers: no auth_token, no decrypted value, auth_token_set instead", async () => {
    const { status, text } = await get("/v1/config/mcp-servers", true);

    expect(status).toBe(200);
    expect(text).not.toContain(SECRET);
    const body = JSON.parse(text);
    expect(body.servers[0]).not.toHaveProperty("auth_token");
    expect(body.servers[0].auth_token_set).toBe(true);
  });

  it("mcp-servers now requires a token", async () => {
    const { status, text } = await get("/v1/config/mcp-servers", false);

    expect(status).toBe(401);
    expect(text).not.toContain(SECRET);
    expect(findMany).not.toHaveBeenCalled();
  });

  it("llm-assignment still requires a token", async () => {
    const { status } = await get("/v1/config/llm-assignment/agent_plan", false);

    expect(status).toBe(401);
    expect(findFirst).not.toHaveBeenCalled();
  });
});

describe("internal /v1/config/internal answers", () => {
  it("llm-assignment returns the decrypted key, with a token", async () => {
    const { status, text } = await get(
      "/v1/config/internal/llm-assignment/agent_plan",
      true,
    );

    expect(status).toBe(200);
    expect(JSON.parse(text).provider.api_key).toBe(SECRET);
  });

  it("llm-assignment requires a token, since the org comes from it", async () => {
    const { status } = await get(
      "/v1/config/internal/llm-assignment/agent_plan",
      false,
    );

    expect(status).toBe(401);
    expect(findFirst).not.toHaveBeenCalled();
  });

  it("mcp-servers answers the agent's tokenless poll with the tokens", async () => {
    // Pins the mount order: if /v1/config's requireRoles() ran first, this is 401.
    const { status, text } = await get(
      "/v1/config/internal/mcp-servers",
      false,
    );

    expect(status).toBe(200);
    expect(JSON.parse(text).servers[0].auth_token).toBe(SECRET);
  });

  // Istio's notPaths is case-sensitive, Express mount paths are not: a mixed-case
  // prefix would pass the mesh with a user token alone and reach this router.
  it.each([
    "/v1/config/INTERNAL/llm-assignment/agent_plan",
    "/v1/config/Internal/mcp-servers",
    "/V1/config/internal/mcp-servers",
  ])("refuses the non-exact-case path %s, without a lookup", async (path) => {
    const { status, text } = await get(path, true);

    expect(status).toBe(404);
    expect(text).not.toContain(SECRET);
    expect(findFirst).not.toHaveBeenCalled();
    expect(findMany).not.toHaveBeenCalled();
  });
});
