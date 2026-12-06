import { describe, it, expect, beforeAll, afterAll } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { requireRoles } from "../lib/auth";
import { ADMIN_PORTAL_ROLES } from "../lib/roles";
import meRoutes from "./meRoutes";

/**
 * Phase 13, step 13.2. The UIs stop decoding the access token; /oauth2/userinfo
 * gives them roles but neither the display name nor org_id, so GET /v1/admin/me
 * answers those from the caller's own verified token.
 *
 * Pinned here: it is open to ANY valid token (a chat user holds no admin role, and
 * app.ts mounts it ahead of the admin-role guard), it needs a token, and it never
 * echoes the token or roles.
 */
const ORG = "a0000000-0000-4000-8000-000000000002";

let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
  // Stand-in for `authenticate`: the test header picks the verified context.
  app.use((req, _res, next) => {
    if (req.headers["x-test-user"] === "chat-user") {
      (req as unknown as { userContext: unknown }).userContext = {
        userId: "chat-user",
        orgId: ORG,
        activeOrgId: ORG,
        roles: ["public_user"],
        accessToken: "eyJ.secret.token",
        sub: "sub-1",
        sid: "sid-1",
        azp: "oauth2-proxy",
        name: "Chat User",
        email: "chat@example.test",
      };
    }
    next();
  });
  // Same order as app.ts: /me first, then the admin-role guard.
  app.use("/v1/admin/me", meRoutes);
  app.use("/v1/admin", requireRoles(...ADMIN_PORTAL_ROLES));
  app.get("/v1/admin/organizations", (_req, res) => res.json({ ok: true }));
  await new Promise<void>((resolve) => {
    server = app.listen(0, resolve);
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
});

const get = (path: string, user?: string) =>
  fetch(`${base}${path}`, {
    headers: user ? { "x-test-user": user } : {},
  });

describe("GET /v1/admin/me", () => {
  it("answers a caller with no admin role, from its own claims", async () => {
    const res = await get("/v1/admin/me", "chat-user");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      user_id: "chat-user",
      sub: "sub-1",
      name: "Chat User",
      email: "chat@example.test",
      org_id: ORG,
    });
  });

  it("never echoes the token or the roles", async () => {
    const body = await (await get("/v1/admin/me", "chat-user")).text();
    expect(body).not.toContain("eyJ");
    expect(body).not.toContain("public_user");
  });

  it("is 401 without a token", async () => {
    expect((await get("/v1/admin/me")).status).toBe(401);
  });

  it("does not open the rest of /v1/admin to the same caller", async () => {
    expect((await get("/v1/admin/organizations", "chat-user")).status).toBe(
      403,
    );
  });
});
