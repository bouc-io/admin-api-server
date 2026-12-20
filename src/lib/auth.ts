import { Request, Response, NextFunction } from "express";
import { createComponentLogger } from "./logger";
import { BOUC_ROLES } from "./roles";
import { verifyAccessToken } from "./tokenVerifier";
import { runWithLogIdentity } from "./logContext";

const log = createComponentLogger("auth");

export interface UserContext {
  userId: string;
  orgId: string | null;
  /** Resolved active org for this request: bouc_* staff can switch via X-Active-Org; org_admin is pinned to JWT org_id. */
  activeOrgId: string | null;
  roles: string[];
  accessToken: string;
  /** `sub`: the stable Keycloak user id. `userId` is the username, which can be renamed. */
  sub: string | null;
  /** `sid`: the SSO session this token belongs to. */
  sid: string | null;
  /** `azp`: the client that requested the token. */
  azp: string | null;
  /** `name`: the display name (Keycloak's given + family name), for GET /v1/admin/me. */
  name?: string | null;
  /** `email`, for GET /v1/admin/me. */
  email?: string | null;
}

/**
 * Request carrying the context `authenticate` resolved. Declared locally rather
 * than through a global Express augmentation so the type stays visible where it
 * is used.
 */
interface AuthedRequest extends Request {
  userContext?: UserContext;
}

export const isBoucRole = (roles: string[]): boolean =>
  roles.some((r) => BOUC_ROLES.includes(r as (typeof BOUC_ROLES)[number]));

/**
 * Pull the bearer token out of the Authorization header.
 *
 * oauth2-proxy sets both `set_authorization_header` and
 * `pass_authorization_header`, so Authorization can arrive as a comma-joined
 * list and the Bearer entry is not necessarily first.
 */
const extractBearer = (req: Request): string | null => {
  const authHeader = req.headers.authorization;
  if (!authHeader) return null;

  const token = authHeader
    .split(",")
    .map((s) => s.trim())
    .find((s) => s.startsWith("Bearer "))
    ?.split(" ")[1];

  return token || null;
};

/**
 * Build the user context from VERIFIED claims only.
 *
 * The `x-auth-request-org` and `x-auth-request-roles` fallbacks are gone. They
 * were an `||` over two authorities, which makes a system's strength the weaker
 * of the two: with signature verification in place they would have become the
 * only remaining way to assert an org or a role without proving it.
 *
 * `x-active-org` stays a header on purpose. It is not an identity assertion but
 * a view selector, and it is honoured only for a caller whose bouc_* role came
 * from a verified claim, so at worst a staff member scopes themselves to an org
 * they are already entitled to see.
 */
const contextFromClaims = (
  payload: Record<string, unknown>,
  token: string,
  xActiveOrg: string | null,
): UserContext | null => {
  const userId =
    typeof payload.preferred_username === "string"
      ? payload.preferred_username
      : null;
  if (!userId) return null;

  const realmAccess = payload.realm_access as
    | { roles?: unknown[] }
    | undefined
    | null;
  const roles = Array.isArray(realmAccess?.roles)
    ? realmAccess.roles.filter((r): r is string => typeof r === "string")
    : [];

  const orgId = typeof payload.org_id === "string" ? payload.org_id : null;

  // bouc_* staff can override the active org via header (null = global/all-org
  // view). org_admin and below are always pinned to their JWT org_id.
  const activeOrgId = isBoucRole(roles) ? (xActiveOrg ?? orgId) : orgId;

  return {
    userId,
    orgId,
    activeOrgId,
    roles,
    accessToken: token,
    sub: typeof payload.sub === "string" ? payload.sub : null,
    sid: typeof payload.sid === "string" ? payload.sid : null,
    azp: typeof payload.azp === "string" ? payload.azp : null,
    name: typeof payload.name === "string" ? payload.name : null,
    email: typeof payload.email === "string" ? payload.email : null,
  };
};

/**
 * Verify the bearer token once per request and attach the resulting context.
 *
 * Two deliberate behaviours:
 *  - **No token: continue without a context.** Routes that need identity still
 *    answer 401, through `requireRoles` or their own null check, so the
 *    public/private split of every existing route is unchanged. The one route
 *    built to be called without a token is `/v1/config/internal/mcp-servers`,
 *    which the Istio policy restricts to agent-api's workload identity.
 *  - **A token that fails verification: 401 immediately.** A presented-but-invalid
 *    token is never acceptable, and treating it as anonymous would make an expired
 *    session indistinguishable from no session.
 *
 * Verifying here rather than in `getUserContextFromRequest` also means one
 * verification per request: that helper is called twice on most routes, once by
 * `requireRoles` and once by the controller.
 */
export const authenticate = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  const token = extractBearer(req);
  if (!token) return next();

  try {
    const result = await verifyAccessToken(token);

    if (!result.ok) {
      log.warn(
        {
          verify_reason: result.reason,
          iss: result.claimed?.iss,
          aud: result.claimed?.aud,
          azp: result.claimed?.azp,
          path: req.path,
        },
        "Rejected an unverifiable token",
      );
      res.setHeader("WWW-Authenticate", 'Bearer error="invalid_token"');
      res.status(401).json({
        error: { code: "UNAUTHORIZED", message: "Missing or invalid token" },
      });
      return;
    }

    const ctx = contextFromClaims(
      result.payload as Record<string, unknown>,
      token,
      (req.headers["x-active-org"] as string) || null,
    );
    if (!ctx) {
      log.warn(
        { azp: result.payload.azp, path: req.path },
        "Verified token carries no preferred_username",
      );
      res.setHeader("WWW-Authenticate", 'Bearer error="invalid_token"');
      res.status(401).json({
        error: { code: "UNAUTHORIZED", message: "Missing or invalid token" },
      });
      return;
    }

    (req as AuthedRequest).userContext = ctx;
    // Every line logged for the rest of this request carries user_id and org_id.
    runWithLogIdentity({ userId: ctx.userId, orgId: ctx.orgId }, () => next());
  } catch (err) {
    // Express 4 does not catch a rejected promise from middleware, so an error
    // escaping here would hang the request rather than answer it.
    log.error({ err, path: req.path }, "Token verification errored");
    res.status(401).json({
      error: { code: "UNAUTHORIZED", message: "Missing or invalid token" },
    });
  }
};

/**
 * Read the context `authenticate` resolved. Synchronous, so every call site in
 * the controllers is unchanged; the verification they depend on has already
 * happened in middleware.
 */
export const getUserContextFromRequest = (req: Request): UserContext | null =>
  (req as AuthedRequest).userContext ?? null;

export const getUserIdFromRequest = (req: Request): string | null => {
  const context = getUserContextFromRequest(req);
  return context?.userId || null;
};

/**
 * Middleware: require at least one of the specified roles.
 * Pass no roles to require only a valid token (any authenticated user).
 * Must run after `authenticate`.
 */
export const requireRoles =
  (...allowed: string[]) =>
  (req: Request, res: Response, next: NextFunction) => {
    const ctx = getUserContextFromRequest(req);
    if (!ctx)
      return res.status(401).json({
        error: { code: "UNAUTHORIZED", message: "Missing or invalid token" },
      });
    if (allowed.length > 0 && !ctx.roles.some((r) => allowed.includes(r))) {
      return res.status(403).json({
        error: { code: "FORBIDDEN", message: "Insufficient permissions" },
      });
    }
    next();
  };
