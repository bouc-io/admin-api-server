import { describe, it, expect, beforeEach, vi } from "vitest";
import type { Request, Response, NextFunction } from "express";

/**
 * Middleware-level tests for Phase 3. tokenVerifier is mocked, so these are
 * about what `authenticate` does with a verdict, not about the cryptography:
 * that is covered offline, end to end, in tokenVerifier.test.ts.
 *
 * The cases that matter most here are the org-scoping ones. Phase 1's
 * authorization model keys entirely on `ctx.activeOrgId` and
 * `isBoucRole(ctx.roles)`, so a header that could influence either would reopen
 * every hole Phase 1 closed.
 */
const verifier = vi.hoisted(() => ({
  verifyAccessToken: vi.fn(),
}));

vi.mock("./tokenVerifier", () => verifier);

const BOUC_ORG = "a0000000-0000-4000-8000-000000000001";
const PUBLIC_ORG = "a0000000-0000-4000-8000-000000000002";

const makeReq = (headers: Record<string, string> = {}) =>
  ({ headers, path: "/v1/admin/organizations" }) as unknown as Request;

const makeRes = () => {
  const res = {
    statusCode: 0,
    body: undefined as unknown,
    headers: {} as Record<string, string>,
    setHeader(k: string, v: string) {
      res.headers[k] = v;
      return res;
    },
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(payload: unknown) {
      res.body = payload;
      return res;
    },
  };
  return res as unknown as Response & typeof res;
};

const ok = (payload: Record<string, unknown>) => ({
  ok: true as const,
  payload,
  alg: "RS256",
});

describe("authenticate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("attaches a context built only from verified claims", async () => {
    const { authenticate, getUserContextFromRequest } = await import("./auth");
    verifier.verifyAccessToken.mockResolvedValue(
      ok({
        preferred_username: "martin",
        sub: "a1b2",
        sid: "sess-9",
        azp: "admin-ui",
        name: "Martin Example",
        email: "martin@example.test",
        org_id: BOUC_ORG,
        realm_access: { roles: ["bouc_admin"] },
      }),
    );

    const req = makeReq({ authorization: "Bearer real.token.here" });
    const res = makeRes();
    const next = vi.fn() as unknown as NextFunction;

    await authenticate(req, res, next);

    expect(next).toHaveBeenCalledOnce();
    expect(getUserContextFromRequest(req)).toEqual({
      userId: "martin",
      orgId: BOUC_ORG,
      activeOrgId: BOUC_ORG,
      roles: ["bouc_admin"],
      accessToken: "real.token.here",
      sub: "a1b2",
      sid: "sess-9",
      azp: "admin-ui",
      name: "Martin Example",
      email: "martin@example.test",
    });
  });

  it("401s a token that does not verify, and sets no context", async () => {
    const { authenticate, getUserContextFromRequest } = await import("./auth");
    verifier.verifyAccessToken.mockResolvedValue({
      ok: false,
      reason: "ERR_JWS_SIGNATURE_VERIFICATION_FAILED",
    });

    const req = makeReq({ authorization: "Bearer forged.token.here" });
    const res = makeRes();
    const next = vi.fn() as unknown as NextFunction;

    await authenticate(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(401);
    expect(res.headers["WWW-Authenticate"]).toBe(
      'Bearer error="invalid_token"',
    );
    expect(getUserContextFromRequest(req)).toBeNull();
  });

  it("IGNORES x-auth-request-org and x-auth-request-roles", async () => {
    // The whole point of the phase, and specifically dangerous here: a forged
    // bouc_admin role would make isBoucRole true, which is global access to
    // every org in Phase 1's scoping model.
    const { authenticate, getUserContextFromRequest, isBoucRole } =
      await import("./auth");
    verifier.verifyAccessToken.mockResolvedValue(
      ok({ preferred_username: "piuser-1" }),
    );

    const req = makeReq({
      authorization: "Bearer real.token.here",
      "x-auth-request-org": BOUC_ORG,
      "x-auth-request-roles": "bouc_admin,org_admin",
    });

    await authenticate(req, makeRes(), vi.fn() as unknown as NextFunction);

    const ctx = getUserContextFromRequest(req);
    expect(ctx?.orgId).toBeNull();
    expect(ctx?.activeOrgId).toBeNull();
    expect(ctx?.roles).toEqual([]);
    expect(isBoucRole(ctx?.roles ?? [])).toBe(false);
  });

  it("lets bouc_* staff select an active org with x-active-org", async () => {
    // Kept on purpose: this header is a view selector, not an identity claim,
    // and it is honoured only for a role that came from a verified token.
    const { authenticate, getUserContextFromRequest } = await import("./auth");
    verifier.verifyAccessToken.mockResolvedValue(
      ok({
        preferred_username: "martin",
        org_id: BOUC_ORG,
        realm_access: { roles: ["bouc_admin"] },
      }),
    );

    const req = makeReq({
      authorization: "Bearer real.token.here",
      "x-active-org": PUBLIC_ORG,
    });
    await authenticate(req, makeRes(), vi.fn() as unknown as NextFunction);

    const ctx = getUserContextFromRequest(req);
    expect(ctx?.orgId).toBe(BOUC_ORG);
    expect(ctx?.activeOrgId).toBe(PUBLIC_ORG);
  });

  it("pins a non-staff caller to its own org despite x-active-org", async () => {
    const { authenticate, getUserContextFromRequest } = await import("./auth");
    verifier.verifyAccessToken.mockResolvedValue(
      ok({
        preferred_username: "phase1-orgadmin",
        org_id: PUBLIC_ORG,
        realm_access: { roles: ["org_admin"] },
      }),
    );

    const req = makeReq({
      authorization: "Bearer real.token.here",
      "x-active-org": BOUC_ORG,
    });
    await authenticate(req, makeRes(), vi.fn() as unknown as NextFunction);

    expect(getUserContextFromRequest(req)?.activeOrgId).toBe(PUBLIC_ORG);
  });

  it("passes a request with no token through, leaving the route to 401", async () => {
    // This is what keeps /health, /metrics, /openapi.json and the tokenless
    // /v1/config/internal/mcp-servers route reachable.
    const { authenticate, requireRoles } = await import("./auth");

    const req = makeReq();
    const res = makeRes();
    const next = vi.fn() as unknown as NextFunction;

    await authenticate(req, res, next);
    expect(next).toHaveBeenCalledOnce();
    expect(res.statusCode).toBe(0);

    requireRoles("bouc_admin")(req, res, vi.fn() as unknown as NextFunction);
    expect(res.statusCode).toBe(401);
  });

  it("tolerates a comma-joined Authorization header", async () => {
    // oauth2-proxy sets both set_authorization_header and
    // pass_authorization_header, so the Bearer entry is not necessarily first.
    const { authenticate } = await import("./auth");
    verifier.verifyAccessToken.mockResolvedValue(
      ok({ preferred_username: "martin" }),
    );

    const req = makeReq({
      authorization: "Basic ignored, Bearer real.token.here",
    });
    await authenticate(req, makeRes(), vi.fn() as unknown as NextFunction);

    expect(verifier.verifyAccessToken).toHaveBeenCalledWith("real.token.here");
  });

  it("401s rather than 500s when verification throws", async () => {
    // Express 4 does not catch a rejected promise from middleware, so an
    // uncaught error here would hang the request instead of answering it.
    const { authenticate } = await import("./auth");
    verifier.verifyAccessToken.mockRejectedValue(new Error("jwks exploded"));

    const req = makeReq({ authorization: "Bearer real.token.here" });
    const res = makeRes();
    const next = vi.fn() as unknown as NextFunction;

    await authenticate(req, res, next);

    expect(res.statusCode).toBe(401);
    expect(next).not.toHaveBeenCalled();
  });

  it("401s a verified token that carries no preferred_username", async () => {
    const { authenticate } = await import("./auth");
    verifier.verifyAccessToken.mockResolvedValue(ok({ sub: "a1b2" }));

    const req = makeReq({ authorization: "Bearer real.token.here" });
    const res = makeRes();

    await authenticate(req, res, vi.fn() as unknown as NextFunction);
    expect(res.statusCode).toBe(401);
  });

  it("requireRoles still 403s a verified caller without the role", async () => {
    const { authenticate, requireRoles } = await import("./auth");
    verifier.verifyAccessToken.mockResolvedValue(
      ok({
        preferred_username: "piuser-1",
        realm_access: { roles: ["public_user"] },
      }),
    );

    const req = makeReq({ authorization: "Bearer real.token.here" });
    const res = makeRes();
    await authenticate(req, res, vi.fn() as unknown as NextFunction);

    requireRoles("bouc_admin")(req, res, vi.fn() as unknown as NextFunction);
    expect(res.statusCode).toBe(403);
  });
});
